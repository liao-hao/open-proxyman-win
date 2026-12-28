import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Rules } from '@shared/protocol'

export interface MapLocalAllowlistOptions {
  /** App-managed Map Local storage directory (always authorized for files within it). */
  managedDir: () => string
  /** Current active/saved rules snapshot. */
  getRules: () => Rules | null
}

function expandHome(inputPath: string): string {
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2))
  }
  return inputPath
}

function normalizeForCompare(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

/**
 * Resolves a filesystem path to its canonical real path.
 * - Rejects non-strings, empty/whitespace-only strings, and NUL bytes.
 * - Expands leading `~/` or `~\`.
 * - Resolves symlinks for existing paths, and for non-existent paths resolves
 *   the nearest existing ancestor while rejecting dangling symlinks.
 */
export function canonicalizePath(inputPath: string): string {
  if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
    throw new Error('Invalid file path')
  }
  if (inputPath.includes('\0')) {
    throw new Error('Invalid file path: NUL byte is not allowed')
  }

  const resolved = path.resolve(expandHome(inputPath))
  let current = resolved
  const remainder: string[] = []

  while (true) {
    try {
      const real = fs.realpathSync(current)
      return remainder.length === 0 ? real : path.join(real, ...remainder.reverse())
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        try {
          if (fs.lstatSync(current).isSymbolicLink()) {
            throw new Error('Access denied: dangling symbolic link is not allowed')
          }
        } catch (lstatErr) {
          if ((lstatErr as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw lstatErr
          }
        }
        const parent = path.dirname(current)
        if (parent === current) {
          return resolved
        }
        remainder.push(path.basename(current))
        current = parent
        continue
      }
      throw err
    }
  }
}

/**
 * Returns true iff `candidate` is strictly contained within `baseDir`
 * (neither equal to `baseDir` nor escaping above it).
 */
export function isPathStrictlyWithin(candidate: string, baseDir: string): boolean {
  const rel = path.relative(normalizeForCompare(baseDir), normalizeForCompare(candidate))
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

/**
 * Main-process allowlist controlling which filesystem paths the renderer may
 * read or write via `maplocal:readFile` and `maplocal:writeFile`.
 */
export class MapLocalPathAllowlist {
  private readonly dynamicFiles = new Set<string>()
  private readonly dynamicDirs = new Set<string>()

  constructor(private readonly options: MapLocalAllowlistOptions) {}

  authorizeFile(filePath: string): void {
    try {
      this.dynamicFiles.add(normalizeForCompare(canonicalizePath(filePath)))
    } catch {
      /* ignore invalid paths */
    }
  }

  authorizeDirectory(dirPath: string): void {
    try {
      this.dynamicDirs.add(normalizeForCompare(canonicalizePath(dirPath)))
    } catch {
      /* ignore invalid paths */
    }
  }

  authorizeDialogPath(selectedPath: string): void {
    try {
      const stat = fs.statSync(selectedPath)
      if (stat.isDirectory()) {
        this.authorizeDirectory(selectedPath)
        return
      }
    } catch {
      /* non-existent path (e.g. showSaveDialog target) -> treat as file */
    }
    this.authorizeFile(selectedPath)
  }

  clearDynamic(): void {
    this.dynamicFiles.clear()
    this.dynamicDirs.clear()
  }

  /**
   * Validates that `requestedPath` is within the authorized set and returns
   * its canonicalized path for safe fs access. Throws if unauthorized.
   */
  assertAuthorized(requestedPath: string): string {
    const canonical = canonicalizePath(requestedPath)
    const canonicalKey = normalizeForCompare(canonical)

    // 1. Explicitly authorized files (dialogs, maplocal:createFile)
    if (this.dynamicFiles.has(canonicalKey)) {
      return canonical
    }

    // 2. App-managed Map Local storage directory
    const managedDir = this.tryCanonicalize(this.options.managedDir())
    if (managedDir && isPathStrictlyWithin(canonical, managedDir)) {
      return canonical
    }

    // 3. Explicitly authorized directories (directory picker)
    for (const dir of this.dynamicDirs) {
      if (isPathStrictlyWithin(canonical, dir)) {
        return canonical
      }
    }

    // 4. Active / saved Map Local rules
    const mapLocalRules = this.options.getRules()?.mapLocal ?? []
    for (const rule of mapLocalRules) {
      if (!rule?.filePath || typeof rule.filePath !== 'string' || !rule.filePath.trim()) continue
      const ruleCanonical = this.tryCanonicalize(rule.filePath)
      if (!ruleCanonical) continue
      if (rule.isDirectory) {
        if (isPathStrictlyWithin(canonical, ruleCanonical)) {
          return canonical
        }
      } else if (normalizeForCompare(ruleCanonical) === canonicalKey) {
        return canonical
      }
    }

    throw new Error('Access denied: path is not authorized for Map Local access')
  }

  private tryCanonicalize(p: string): string | null {
    try {
      return canonicalizePath(p)
    } catch {
      return null
    }
  }
}

/**
 * Validates that a single export folder or file name segment cannot traverse
 * directories or reference alternate drives/streams.
 */
export function assertSafeExportSegment(name: unknown, label: string): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty string`)
  }
  if (name.includes('\0')) {
    throw new Error(`Invalid ${label}: NUL byte is not allowed`)
  }
  if (name.includes('/') || name.includes('\\')) {
    throw new Error(`Invalid ${label}: path separators are not allowed`)
  }
  if (name.includes(':')) {
    throw new Error(`Invalid ${label}: drive letters and colons are not allowed`)
  }
  if (name === '.' || name === '..' || name.includes('..')) {
    throw new Error(`Invalid ${label}: parent directory references are not allowed`)
  }
  if (path.basename(name) !== name) {
    throw new Error(`Invalid ${label}: must be a single path segment`)
  }
  return name
}

export interface FolderExportPayload {
  defaultName?: string
  files: { name: string; text: string }[]
}

/**
 * Safely exports a set of text files into a validated subfolder strictly
 * contained within `baseDir`. Validates all names and path containment before
 * creating any directories or writing any files.
 */
export function exportFolderSafe(
  baseDir: string,
  payload: FolderExportPayload
): { ok: true; dir: string; count: number } {
  const canonicalBase = canonicalizePath(baseDir)
  const resolvedBase = path.resolve(canonicalBase)

  const folderSegment = assertSafeExportSegment(payload?.defaultName ?? 'export.folder', 'export folder name')
  if (!payload || !Array.isArray(payload.files)) {
    throw new Error('Invalid export payload: files must be an array')
  }

  const targetDir = path.resolve(resolvedBase, folderSegment)
  if (!isPathStrictlyWithin(targetDir, resolvedBase)) {
    throw new Error('Invalid export folder path: escapes selected directory')
  }
  const canonicalTargetDir = canonicalizePath(targetDir)
  if (!isPathStrictlyWithin(canonicalTargetDir, resolvedBase)) {
    throw new Error('Invalid export folder path: symbolic link escapes selected directory')
  }

  // Validate all file entries before performing any filesystem writes.
  const validatedFiles: { targetPath: string; text: string }[] = []
  for (const f of payload.files) {
    const fileSegment = assertSafeExportSegment(f?.name, 'export file name')
    const targetFile = path.resolve(canonicalTargetDir, fileSegment)
    if (!isPathStrictlyWithin(targetFile, canonicalTargetDir) || !isPathStrictlyWithin(targetFile, resolvedBase)) {
      throw new Error('Invalid export file path: escapes export directory')
    }
    const canonicalTargetFile = canonicalizePath(targetFile)
    if (
      !isPathStrictlyWithin(canonicalTargetFile, canonicalTargetDir) ||
      !isPathStrictlyWithin(canonicalTargetFile, resolvedBase)
    ) {
      throw new Error('Invalid export file path: symbolic link escapes export directory')
    }
    validatedFiles.push({ targetPath: canonicalTargetFile, text: String(f.text ?? '') })
  }

  fs.mkdirSync(canonicalTargetDir, { recursive: true })
  for (const f of validatedFiles) {
    fs.writeFileSync(f.targetPath, f.text, 'utf8')
  }

  return { ok: true, dir: canonicalTargetDir, count: validatedFiles.length }
}
