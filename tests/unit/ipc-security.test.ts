import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import type { Rules } from '@shared/protocol'
import { createDefaultRules } from '../../src/shared/defaultRules'
import {
  assertSafeExportSegment,
  exportFolderSafe,
  MapLocalPathAllowlist
} from '../../src/main/ipc-security'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'opx-ipc-security-'))
}

describe('Electron renderer sandbox & preload compatibility', () => {
  it('enables sandbox, contextIsolation, and disables nodeIntegration in BrowserWindow webPreferences', () => {
    const mainFile = path.join(ROOT, 'src/main/index.ts')
    const source = fs.readFileSync(mainFile, 'utf8')
    const sf = ts.createSourceFile(mainFile, source, ts.ScriptTarget.Latest, true)

    let foundWebPreferences = false
    const props = new Map<string, string>()

    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'webPreferences' &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        foundWebPreferences = true
        for (const prop of node.initializer.properties) {
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
            props.set(prop.name.text, prop.initializer.getText(sf))
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)

    expect(foundWebPreferences).toBe(true)
    expect(props.get('sandbox')).toBe('true')
    expect(props.get('contextIsolation')).toBe('true')
    expect(props.get('nodeIntegration')).toBe('false')
  })

  it('preload script only imports runtime APIs from electron', () => {
    const preloadFile = path.join(ROOT, 'src/preload/index.ts')
    const source = fs.readFileSync(preloadFile, 'utf8')
    const sf = ts.createSourceFile(preloadFile, source, ts.ScriptTarget.Latest, true)

    const runtimeImports: string[] = []
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        if (!stmt.importClause?.isTypeOnly) {
          runtimeImports.push(stmt.moduleSpecifier.text)
        }
      }
    }

    expect(runtimeImports).toEqual(['electron'])
  })
})

describe('MapLocalPathAllowlist', () => {
  let tmpRoot: string
  let managedDir: string
  let outsideDir: string
  let rules: Rules

  beforeEach(() => {
    tmpRoot = createTempDir()
    managedDir = path.join(tmpRoot, 'data', 'map-local')
    outsideDir = path.join(tmpRoot, 'outside')
    fs.mkdirSync(managedDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    rules = createDefaultRules()
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  function makeAllowlist(): MapLocalPathAllowlist {
    return new MapLocalPathAllowlist({
      managedDir: () => managedDir,
      getRules: () => rules
    })
  }

  it('allows files inside the app-managed map-local directory', () => {
    const allowlist = makeAllowlist()
    const existingFile = path.join(managedDir, 'response-1.json')
    fs.writeFileSync(existingFile, '{"ok":true}', 'utf8')

    const authorizedExisting = allowlist.assertAuthorized(existingFile)
    expect(fs.readFileSync(authorizedExisting, 'utf8')).toBe('{"ok":true}')

    // Non-existent file inside managed directory (e.g. pending write)
    const newFile = path.join(managedDir, 'response-2.json')
    const authorizedNew = allowlist.assertAuthorized(newFile)
    fs.writeFileSync(authorizedNew, '{"created":true}', 'utf8')
    expect(fs.readFileSync(newFile, 'utf8')).toBe('{"created":true}')
  })

  it('allows paths returned by save/open dialogs and maplocal:createFile', () => {
    const allowlist = makeAllowlist()
    const csvTarget = path.join(outsideDir, 'traffic.csv')
    const pickedFile = path.join(outsideDir, 'mock.json')
    fs.writeFileSync(pickedFile, '{"mock":1}', 'utf8')

    // Unauthorized before dialog approval
    expect(() => allowlist.assertAuthorized(csvTarget)).toThrow(/Access denied/i)
    expect(() => allowlist.assertAuthorized(pickedFile)).toThrow(/Access denied/i)

    // Authorized via dialog:save (non-existent file) and dialog:open (existing file)
    allowlist.authorizeFile(csvTarget)
    allowlist.authorizeDialogPath(pickedFile)

    const safeCsv = allowlist.assertAuthorized(csvTarget)
    fs.writeFileSync(safeCsv, 'a,b\n1,2\n', 'utf8')
    expect(fs.readFileSync(csvTarget, 'utf8')).toBe('a,b\n1,2\n')

    const safePicked = allowlist.assertAuthorized(pickedFile)
    expect(fs.readFileSync(safePicked, 'utf8')).toBe('{"mock":1}')

    // Clearing dynamic grants revokes dialog-only paths
    allowlist.clearDynamic()
    expect(() => allowlist.assertAuthorized(csvTarget)).toThrow(/Access denied/i)
    expect(() => allowlist.assertAuthorized(pickedFile)).toThrow(/Access denied/i)
  })

  it('allows files inside a directory selected via dialog:open', () => {
    const allowlist = makeAllowlist()
    const pickedDir = path.join(outsideDir, 'mock-dir')
    fs.mkdirSync(pickedDir, { recursive: true })
    const nestedFile = path.join(pickedDir, 'users.json')
    fs.writeFileSync(nestedFile, '[]', 'utf8')

    allowlist.authorizeDialogPath(pickedDir)
    expect(fs.readFileSync(allowlist.assertAuthorized(nestedFile), 'utf8')).toBe('[]')
    // Directory itself is not authorized as a file target
    expect(() => allowlist.assertAuthorized(pickedDir)).toThrow(/Access denied/i)
  })

  it('allows files registered in active/saved Map Local rules (file and directory rules)', () => {
    const allowlist = makeAllowlist()
    const ruleFile = path.join(outsideDir, 'rule-response.json')
    const ruleDir = path.join(outsideDir, 'rule-dir')
    const ruleDirFile = path.join(ruleDir, 'nested', 'item.json')
    fs.writeFileSync(ruleFile, '{"rule":true}', 'utf8')
    fs.mkdirSync(path.dirname(ruleDirFile), { recursive: true })
    fs.writeFileSync(ruleDirFile, '{"dir":true}', 'utf8')

    rules = {
      ...rules,
      mapLocal: [
        { id: '1', enabled: true, url: 'https://api.example.com/one', filePath: ruleFile },
        { id: '2', enabled: true, url: 'https://api.example.com/dir/*', filePath: ruleDir, isDirectory: true }
      ]
    }

    expect(fs.readFileSync(allowlist.assertAuthorized(ruleFile), 'utf8')).toBe('{"rule":true}')
    expect(fs.readFileSync(allowlist.assertAuthorized(ruleDirFile), 'utf8')).toBe('{"dir":true}')

    // Removing rules revokes access
    rules = { ...rules, mapLocal: [] }
    expect(() => allowlist.assertAuthorized(ruleFile)).toThrow(/Access denied/i)
    expect(() => allowlist.assertAuthorized(ruleDirFile)).toThrow(/Access denied/i)
  })

  it('rejects arbitrary paths, sibling-prefix tricks, parent traversal, NUL bytes, and empty paths', () => {
    const allowlist = makeAllowlist()
    const secretFile = path.join(outsideDir, 'secret.txt')
    fs.writeFileSync(secretFile, 'top-secret', 'utf8')

    // Sibling directory sharing the same string prefix as managedDir
    const siblingDir = `${managedDir}-evil`
    fs.mkdirSync(siblingDir, { recursive: true })
    const siblingFile = path.join(siblingDir, 'steal.json')
    fs.writeFileSync(siblingFile, 'nope', 'utf8')

    expect(() => allowlist.assertAuthorized(secretFile)).toThrow(/Access denied/i)
    expect(() => allowlist.assertAuthorized(siblingFile)).toThrow(/Access denied/i)
    expect(() => allowlist.assertAuthorized(path.join(managedDir, '..', '..', 'outside', 'secret.txt'))).toThrow(
      /Access denied/i
    )
    expect(() => allowlist.assertAuthorized(path.join(managedDir, 'ok.json\0.txt'))).toThrow(/NUL/i)
    expect(() => allowlist.assertAuthorized('')).toThrow(/Invalid file path/i)
    expect(() => allowlist.assertAuthorized('   ')).toThrow(/Invalid file path/i)
  })

  it('rejects symlinks inside authorized directories that escape outside the allowlist', () => {
    const allowlist = makeAllowlist()
    const secretFile = path.join(outsideDir, 'secret.txt')
    fs.writeFileSync(secretFile, 'classified', 'utf8')

    const symlinkFile = path.join(managedDir, 'escape-file.json')
    fs.symlinkSync(secretFile, symlinkFile)
    expect(() => allowlist.assertAuthorized(symlinkFile)).toThrow(/Access denied/i)

    const symlinkDir = path.join(managedDir, 'escape-dir')
    fs.symlinkSync(outsideDir, symlinkDir)
    expect(() => allowlist.assertAuthorized(path.join(symlinkDir, 'secret.txt'))).toThrow(/Access denied/i)
    expect(() => allowlist.assertAuthorized(path.join(symlinkDir, 'new-file.txt'))).toThrow(/Access denied/i)

    const danglingLink = path.join(managedDir, 'dangling.json')
    fs.symlinkSync(path.join(outsideDir, 'nonexistent-target.txt'), danglingLink)
    expect(() => allowlist.assertAuthorized(danglingLink)).toThrow(/dangling symbolic link/i)
  })
})

describe('folder:export path traversal protection (exportFolderSafe)', () => {
  let tmpRoot: string
  let baseDir: string
  let outsideDir: string

  beforeEach(() => {
    tmpRoot = createTempDir()
    baseDir = path.join(tmpRoot, 'selected')
    outsideDir = path.join(tmpRoot, 'outside')
    fs.mkdirSync(baseDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('exports valid folder and files strictly inside the selected directory', () => {
    const res = exportFolderSafe(baseDir, {
      defaultName: 'openapi_12_27_2026_21_00_00.folder',
      files: [
        { name: 'api.example.com.yaml', text: 'openapi: 3.0.0\n' },
        { name: 'GET-example.com-v1-users.txt', text: 'GET /v1/users HTTP/1.1\n' }
      ]
    })

    expect(res.ok).toBe(true)
    expect(res.count).toBe(2)
    expect(fs.readFileSync(path.join(res.dir, 'api.example.com.yaml'), 'utf8')).toBe('openapi: 3.0.0\n')
    expect(fs.readFileSync(path.join(res.dir, 'GET-example.com-v1-users.txt'), 'utf8')).toBe(
      'GET /v1/users HTTP/1.1\n'
    )
  })

  it('uses export.folder when defaultName is omitted', () => {
    const res = exportFolderSafe(baseDir, {
      files: [{ name: 'request.txt', text: 'hello' }]
    })

    expect(res.ok).toBe(true)
    expect(path.basename(res.dir)).toBe('export.folder')
    expect(fs.readFileSync(path.join(res.dir, 'request.txt'), 'utf8')).toBe('hello')
  })

  it.each([
    '../outside',
    '..\\outside',
    '..',
    '.',
    'a/b',
    'a\\b',
    'C:evil',
    'C:\\evil',
    'folder\0name',
    'foo..bar',
    '',
    '   '
  ])('rejects unsafe defaultName: %j', (badFolder) => {
    expect(() =>
      exportFolderSafe(baseDir, {
        defaultName: badFolder,
        files: [{ name: 'ok.txt', text: 'data' }]
      })
    ).toThrow(/Invalid export folder name/i)

    expect(fs.readdirSync(baseDir)).toEqual([])
    expect(fs.readdirSync(outsideDir)).toEqual([])
  })

  it.each([
    '../escape.txt',
    '..\\escape.txt',
    '../../outside/pwn.txt',
    '..',
    '.',
    'sub/file.txt',
    'sub\\file.txt',
    'C:file.txt',
    'file.txt:ads',
    'bad\0.txt',
    'a..b.txt',
    '',
    '   '
  ])('rejects unsafe file name %j without writing partial output', (badFile) => {
    expect(() =>
      exportFolderSafe(baseDir, {
        defaultName: 'requests.folder',
        files: [
          { name: 'first-valid.txt', text: 'should not be written' },
          { name: badFile, text: 'pwned' }
        ]
      })
    ).toThrow(/Invalid export file name/i)

    // Pre-validation prevents creating the folder or writing earlier files
    expect(fs.readdirSync(baseDir)).toEqual([])
    expect(fs.readdirSync(outsideDir)).toEqual([])
  })

  it('rejects pre-existing symlinks inside the selected directory that escape baseDir', () => {
    const symlinkFolder = path.join(baseDir, 'export.folder')
    fs.symlinkSync(outsideDir, symlinkFolder)

    expect(() =>
      exportFolderSafe(baseDir, {
        defaultName: 'export.folder',
        files: [{ name: 'pwn.txt', text: 'escaped' }]
      })
    ).toThrow(/symbolic link escapes/i)

    expect(fs.readdirSync(outsideDir)).toEqual([])
  })

  it('assertSafeExportSegment validates single clean names', () => {
    expect(assertSafeExportSegment('api.example.com.yaml', 'file')).toBe('api.example.com.yaml')
    expect(() => assertSafeExportSegment(null, 'file')).toThrow(/non-empty string/i)
  })
})
