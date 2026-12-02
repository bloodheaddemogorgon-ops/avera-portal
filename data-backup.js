"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync, backup } = require("node:sqlite");
const JSZip = require("jszip");

const BACKUP_FORMAT = "gracedesk-portable-backup";
const BACKUP_VERSION = 1;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
const MAX_DATABASE_BYTES = 512 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_APPEARANCE_BYTES = 64 * 1024;
const MAX_BROWSER_STORAGE_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 10000;
const SAFE_IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.(?:jpe?g|png|webp)$/i;

class DataBackupError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "DataBackupError";
    this.status = status;
  }
}

function normalizeBrowserStorage(browserStorage) {
  if (!browserStorage || typeof browserStorage !== "object" || Array.isArray(browserStorage)) {
    throw new DataBackupError("The browser data in this backup is invalid.");
  }
  const entries = Object.entries(browserStorage);
  if (entries.length > 10000) {
    throw new DataBackupError("There is too much browser data to include in a backup.", 413);
  }
  let totalBytes = 0;
  const normalized = {};
  for (const [key, value] of entries) {
    if (key.length > 512 || typeof value !== "string") {
      throw new DataBackupError("The browser data in this backup is invalid.");
    }
    totalBytes += Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
    if (totalBytes > MAX_BROWSER_STORAGE_BYTES) {
      throw new DataBackupError("Browser data is too large to include in a backup.", 413);
    }
    normalized[key] = value;
  }
  return normalized;
}

async function addDirectoryFiles(zip, directoryPath, archivePrefix) {
  zip.folder(archivePrefix);
  let entries;
  try {
    entries = await fs.readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  const archivedPaths = [];
  for (const entry of entries) {
    if (!entry.isFile() || !SAFE_IMAGE_NAME.test(entry.name)) {
      throw new DataBackupError(`The ${archivePrefix} folder contains an unsupported file.`);
    }
    const filePath = path.join(directoryPath, entry.name);
    const stats = await fs.stat(filePath);
    if (stats.size > MAX_IMAGE_BYTES) {
      throw new DataBackupError(`An image in ${archivePrefix} is larger than 5 MB.`, 413);
    }
    const archivePath = `${archivePrefix}/${entry.name}`;
    zip.file(archivePath, await fs.readFile(filePath));
    archivedPaths.push(archivePath);
  }
  return archivedPaths;
}

async function createPortableDataBackup(options) {
  const {
    database,
    databasePath,
    calendarDatabasePath,
    profilePhotoDirectory,
    schoolLogoDirectory,
    appearancePreferencesPath,
    browserStorage,
  } = options;
  if (!database || typeof database.prepare !== "function") {
    throw new Error("The portal database is not available for backup.");
  }

  const storage = normalizeBrowserStorage(browserStorage || {});
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "gracedesk-backup-"));
  const zip = new JSZip();
  const archivedPaths = [];
  try {
    const portalSnapshotPath = path.join(temporaryDirectory, "portal.sqlite");
    await backup(database, portalSnapshotPath);
    const portalSnapshot = await fs.readFile(portalSnapshotPath);
    if (portalSnapshot.length > MAX_DATABASE_BYTES) {
      throw new DataBackupError("The portal database is too large to include in a backup.", 413);
    }
    zip.file("data/portal.sqlite", portalSnapshot);
    archivedPaths.push("data/portal.sqlite");

    try {
      const calendarStats = await fs.stat(calendarDatabasePath);
      if (calendarStats.isFile() && calendarStats.size > 0) {
        const calendarDatabase = new DatabaseSync(calendarDatabasePath);
        const calendarSnapshotPath = path.join(temporaryDirectory, "calendar.sqlite");
        try {
          await backup(calendarDatabase, calendarSnapshotPath);
        } finally {
          calendarDatabase.close();
        }
        const calendarSnapshot = await fs.readFile(calendarSnapshotPath);
        if (calendarSnapshot.length > MAX_DATABASE_BYTES) {
          throw new DataBackupError("The calendar database is too large to include in a backup.", 413);
        }
        zip.file("data/calendar.sqlite", calendarSnapshot);
        archivedPaths.push("data/calendar.sqlite");
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    archivedPaths.push(...await addDirectoryFiles(zip, profilePhotoDirectory, "data/profile-photos"));
    archivedPaths.push(...await addDirectoryFiles(zip, schoolLogoDirectory, "data/school-logos"));

    if (appearancePreferencesPath) {
      try {
        const appearance = await fs.readFile(appearancePreferencesPath);
        if (appearance.length > MAX_APPEARANCE_BYTES) {
          throw new DataBackupError("Appearance settings are too large to include in a backup.", 413);
        }
        const preferences = JSON.parse(appearance.toString("utf8"));
        if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) {
          throw new DataBackupError("The appearance settings file is invalid.");
        }
        zip.file("data/appearance-preferences.json", appearance);
        archivedPaths.push("data/appearance-preferences.json");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }

    const browserStorageJson = Buffer.from(JSON.stringify(storage), "utf8");
    zip.file("data/browser-storage.json", browserStorageJson);
    archivedPaths.push("data/browser-storage.json");
    zip.file("manifest.json", JSON.stringify({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      files: archivedPaths.sort(),
    }, null, 2));
    const archive = await zip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });
    if (archive.length > MAX_ARCHIVE_BYTES) {
      throw new DataBackupError("The backup file is too large to download.", 413);
    }
    return archive;
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function verifySQLiteDatabase(filePath, description) {
  const database = new DatabaseSync(filePath);
  try {
    const result = database.prepare("PRAGMA quick_check").get();
    if (!result || result.quick_check !== "ok") {
      throw new DataBackupError(`The ${description} in this backup is damaged.`);
    }
  } finally {
    database.close();
  }
}

async function readPortableDataBackup(archiveBuffer) {
  if (!Buffer.isBuffer(archiveBuffer) || !archiveBuffer.length) {
    throw new DataBackupError("Choose a valid GraceDesk backup file.");
  }
  if (archiveBuffer.length > MAX_ARCHIVE_BYTES) {
    throw new DataBackupError("The backup file is larger than 512 MB.", 413);
  }

  let zip;
  try {
    zip = await JSZip.loadAsync(archiveBuffer, { checkCRC32: true });
  } catch {
    throw new DataBackupError("This file is not a valid GraceDesk backup.");
  }
  const archiveEntries = Object.entries(zip.files);
  if (archiveEntries.length > MAX_ARCHIVE_ENTRIES) {
    throw new DataBackupError("This backup contains too many files.", 413);
  }

  const allowedExactPaths = new Set([
    "manifest.json",
    "data/portal.sqlite",
    "data/calendar.sqlite",
    "data/appearance-preferences.json",
    "data/browser-storage.json",
  ]);
  const allowedDirectories = new Set([
    "data/",
    "data/profile-photos/",
    "data/school-logos/",
  ]);
  const files = new Map();
  let totalUncompressedBytes = 0;
  for (const [archivePath, entry] of archiveEntries) {
    if (entry.dir) {
      if (!allowedDirectories.has(archivePath)) {
        throw new DataBackupError("This backup contains an unsupported folder.");
      }
      continue;
    }
    const isImage = archivePath.startsWith("data/profile-photos/")
      || archivePath.startsWith("data/school-logos/");
    const imageName = archivePath.slice(archivePath.lastIndexOf("/") + 1);
    if (!allowedExactPaths.has(archivePath)
      && !(isImage && SAFE_IMAGE_NAME.test(imageName)
        && archivePath.split("/").length === 3)) {
      throw new DataBackupError("This backup contains an unsupported file or path.");
    }
    const uncompressedSize = entry._data?.uncompressedSize;
    if (Number.isFinite(uncompressedSize)) {
      totalUncompressedBytes += uncompressedSize;
      if (totalUncompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
        throw new DataBackupError("The uncompressed backup is too large.", 413);
      }
      if ((archivePath.endsWith(".sqlite") && uncompressedSize > MAX_DATABASE_BYTES)
        || (isImage && uncompressedSize > MAX_IMAGE_BYTES)
        || (archivePath.endsWith("appearance-preferences.json") && uncompressedSize > MAX_APPEARANCE_BYTES)
        || (archivePath.endsWith("browser-storage.json") && uncompressedSize > MAX_BROWSER_STORAGE_BYTES)) {
        throw new DataBackupError("A file in this backup exceeds its allowed size.", 413);
      }
    }
    files.set(archivePath, await entry.async("nodebuffer"));
  }

  const manifestBuffer = files.get("manifest.json");
  if (!manifestBuffer) throw new DataBackupError("This is not a GraceDesk backup.");
  let manifest;
  try {
    manifest = JSON.parse(manifestBuffer.toString("utf8"));
  } catch {
    throw new DataBackupError("The backup manifest is invalid.");
  }
  if (manifest?.format !== BACKUP_FORMAT || manifest.version !== BACKUP_VERSION
    || !Array.isArray(manifest.files)) {
    throw new DataBackupError("This backup format is not supported by this version of GraceDesk.");
  }
  const actualPaths = [...files.keys()].filter((archivePath) => archivePath !== "manifest.json").sort();
  if (JSON.stringify([...manifest.files].sort()) !== JSON.stringify(actualPaths)) {
    throw new DataBackupError("The backup file list is invalid.");
  }
  if (!files.has("data/portal.sqlite") || !files.has("data/browser-storage.json")) {
    throw new DataBackupError("This backup is missing required portal data.");
  }

  let browserStorage;
  try {
    browserStorage = normalizeBrowserStorage(JSON.parse(files.get("data/browser-storage.json").toString("utf8")));
  } catch (error) {
    if (error instanceof DataBackupError) throw error;
    throw new DataBackupError("The browser data in this backup is invalid.");
  }
  if (files.has("data/appearance-preferences.json")) {
    try {
      const preferences = JSON.parse(files.get("data/appearance-preferences.json").toString("utf8"));
      if (!preferences || typeof preferences !== "object" || Array.isArray(preferences)) {
        throw new Error("Invalid appearance preferences.");
      }
    } catch {
      throw new DataBackupError("The appearance settings in this backup are invalid.");
    }
  }

  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "gracedesk-backup-check-"));
  try {
    for (const [archivePath, description] of [
      ["data/portal.sqlite", "portal database"],
      ["data/calendar.sqlite", "calendar database"],
    ]) {
      if (!files.has(archivePath)) continue;
      const filePath = path.join(temporaryDirectory, path.basename(archivePath));
      await fs.writeFile(filePath, files.get(archivePath), { flag: "wx" });
      try {
        verifySQLiteDatabase(filePath, description);
      } catch (error) {
        if (error instanceof DataBackupError) throw error;
        throw new DataBackupError(`The ${description} in this backup is invalid.`);
      }
    }
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }

  return {
    database: files.get("data/portal.sqlite"),
    calendarDatabase: files.get("data/calendar.sqlite") || null,
    profilePhotos: [...files.entries()]
      .filter(([archivePath]) => archivePath.startsWith("data/profile-photos/"))
      .map(([archivePath, contents]) => [path.basename(archivePath), contents]),
    schoolLogos: [...files.entries()]
      .filter(([archivePath]) => archivePath.startsWith("data/school-logos/"))
      .map(([archivePath, contents]) => [path.basename(archivePath), contents]),
    appearancePreferences: files.get("data/appearance-preferences.json") || null,
    browserStorage,
  };
}

async function pathExists(filePath) {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function applyPortableDataBackup(backupData, targetPaths) {
  const {
    databasePath,
    calendarDatabasePath,
    profilePhotoDirectory,
    schoolLogoDirectory,
    appearancePreferencesPath,
  } = targetPaths;
  const stagingDirectory = await fs.mkdtemp(path.join(path.dirname(databasePath), ".gracedesk-restore-"));
  const stagedDirectory = path.join(stagingDirectory, "incoming");
  const previousDirectory = path.join(stagingDirectory, "previous");
  await fs.mkdir(stagedDirectory);
  await fs.mkdir(previousDirectory);
  const stagedPortalDatabase = path.join(stagedDirectory, "portal.sqlite");
  const stagedCalendarDatabase = path.join(stagedDirectory, "calendar.sqlite");
  const stagedProfilePhotos = path.join(stagedDirectory, "profile-photos");
  const stagedSchoolLogos = path.join(stagedDirectory, "school-logos");
  await fs.writeFile(stagedPortalDatabase, backupData.database, { flag: "wx" });
  if (backupData.calendarDatabase) {
    await fs.writeFile(stagedCalendarDatabase, backupData.calendarDatabase, { flag: "wx" });
  }
  await fs.mkdir(stagedProfilePhotos);
  for (const [filename, contents] of backupData.profilePhotos) {
    await fs.writeFile(path.join(stagedProfilePhotos, filename), contents, { flag: "wx" });
  }
  await fs.mkdir(stagedSchoolLogos);
  for (const [filename, contents] of backupData.schoolLogos) {
    await fs.writeFile(path.join(stagedSchoolLogos, filename), contents, { flag: "wx" });
  }
  const stagedAppearance = appearancePreferencesPath && backupData.appearancePreferences
    ? path.join(stagedDirectory, "appearance-preferences.json")
    : null;
  if (stagedAppearance) {
    await fs.writeFile(stagedAppearance, backupData.appearancePreferences, { flag: "wx" });
  }

  const replacements = [
    { source: stagedPortalDatabase, destination: databasePath },
    { source: backupData.calendarDatabase ? stagedCalendarDatabase : null, destination: calendarDatabasePath },
    { source: stagedProfilePhotos, destination: profilePhotoDirectory },
    { source: stagedSchoolLogos, destination: schoolLogoDirectory },
    ...(appearancePreferencesPath
      ? [{ source: stagedAppearance, destination: appearancePreferencesPath }]
      : []),
    ...[databasePath, calendarDatabasePath].flatMap((filePath) =>
      ["-wal", "-shm", ".journal"].map((suffix) => ({
        source: null,
        destination: `${filePath}${suffix}`,
      }))),
  ];
  const movedPrevious = [];
  const installed = [];
  try {
    for (let index = 0; index < replacements.length; index += 1) {
      const replacement = replacements[index];
      await fs.mkdir(path.dirname(replacement.destination), { recursive: true });
      if (await pathExists(replacement.destination)) {
        const previousPath = path.join(previousDirectory, String(index));
        await fs.rename(replacement.destination, previousPath);
        movedPrevious.push({ destination: replacement.destination, previousPath });
      }
      if (replacement.source) {
        await fs.rename(replacement.source, replacement.destination);
        installed.push(replacement.destination);
      }
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const destination of installed.reverse()) {
      try {
        await fs.rm(destination, { recursive: true, force: true });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    for (const previous of movedPrevious.reverse()) {
      try {
        await fs.rename(previous.previousPath, previous.destination);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      throw new AggregateError([error, ...rollbackErrors], "The data restore failed and could not be fully rolled back.");
    }
    throw error;
  } finally {
    await fs.rm(stagingDirectory, { recursive: true, force: true });
  }
}

async function writePortableBackup(archiveBuffer, backupDirectory, namePrefix) {
  await fs.mkdir(backupDirectory, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `${namePrefix}-${timestamp}.zip`;
  const destinationPath = path.join(backupDirectory, filename);
  const temporaryPath = `${destinationPath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporaryPath, archiveBuffer, { flag: "wx" });
    await fs.rename(temporaryPath, destinationPath);
    return destinationPath;
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }
}

module.exports = {
  DataBackupError,
  createPortableDataBackup,
  readPortableDataBackup,
  applyPortableDataBackup,
  writePortableBackup,
};
