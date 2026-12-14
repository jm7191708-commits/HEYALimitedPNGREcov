import "./env.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

import { normalizeEmail } from "./applicant-identity.js";
import { storage } from "./storage.js";

// Location comes only from storage.js (DASHBOARD_SETTINGS_PATH or
// RENDER_DISK_MOUNT_PATH/dashboard-settings.json).
const settingsPath = storage.settingsPath;
const dataDir = path.dirname(settingsPath);
const isProduction = storage.isProduction;
// First-time creation of the settings file in production must be asked for.
const allowInit = !isProduction || process.env.DASHBOARD_SETTINGS_ALLOW_INIT === "1";

export class SettingsUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "SettingsUnavailableError";
    this.statusCode = 503;
  }
}

console.log(`[settings] path=${settingsPath}`);
if (!isProduction) fs.mkdirSync(dataDir, { recursive: true });

const cleanText = (value) => String(value || "").trim();
const clampText = (value, max = 160) => cleanText(value).slice(0, max);
const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(value));
const isSafeAvatarUrl = (value) => {
  const next = cleanText(value);
  if (!next) return true;
  return /^(https?:\/\/|\/|data:image\/)/i.test(next);
};

const allowedViews = new Set(["dashboard", "positions", "applicants", "settings", "requisitions"]);
const allowedDensity = new Set(["balanced", "dense"]);
const allowedAccent = new Set(["orange", "gold"]);
// Dashboard visual themes (admin-dashboard/frontend/scss/themes). "studio" is the default.
const allowedTheme = new Set(["studio", "heya-classic"]);
const allowedPermissions = new Set(["read-only", "read-write", "admin-access"]);
const defaultDashboardEmail = normalizeEmail(process.env.DASHBOARD_ADMIN_EMAIL) || "admin@heya.com.pg";
const defaultDashboardImageUrl = cleanText(process.env.DASHBOARD_PROFILE_IMAGE_URL || "/imgs/heya-talent-solutions-mark.jpg?v=20260518");
const defaultMcpEndpoint = cleanText(process.env.MCP_ENDPOINT || process.env.ROXANNE_MCP_ENDPOINT || "https://roxannemcp.onrender.com").replace(/\/+$/, "");

const pluginKeys = [
  "aiAssistant",
  "tweaksPanel",
  "analyticsPro",
  "customerCrm",
  "marketingFunnel",
  "jobBoardBooster"
];

const defaultSettings = {
  accountSettings: {
    id: "acct-dashboard-admin",
    userId: "dashboard-admin",
    fullName: "Heya Talent Solutions Admin",
    email: defaultDashboardEmail,
    phone: "",
    role: "Dashboard Admin",
    avatarUrl: defaultDashboardImageUrl,
    notificationPreferences: {
      inApp: true,
      emailAlerts: false,
      newApplications: true,
      newMessages: true,
      productUpdates: false
    },
    displayPreferences: {
      defaultView: "dashboard",
      density: "balanced",
      accent: "orange",
      theme: "studio"
    },
    createdAt: null,
    updatedAt: null
  },
  profile: {
    username: "dashboard-admin",
    displayName: "Heya Talent Solutions Admin",
    email: defaultDashboardEmail,
    avatarUrl: defaultDashboardImageUrl
  },
  preferences: {
    defaultView: "dashboard",
    density: "balanced",
    accent: "orange",
    theme: "studio"
  },
  plugins: {
    aiAssistant: true,
    tweaksPanel: true,
    analyticsPro: false,
    customerCrm: false,
    marketingFunnel: false,
    jobBoardBooster: false
  },
    mcp: {
      enabled: false,
      connected: false,
      serverLabel: "roxanneMCP server",
      proxyPath: "/api/mcp/proxy",
    facebookAuthPath: "/facebook/auth",
      linkedinAuthPath: "/linkedin/auth",
    endpoint: defaultMcpEndpoint,
    apiKey: "",
    permissions: "read-only"
  },
  integrations: {
    mcpConfigurations: {
      provider: "RoxanneAI",
      enabled: true,
      hubLabel: "Powered by RoxanneAI",
      endpoint: defaultMcpEndpoint,
      notes: "Use this area to connect MCP-powered dashboard extensions and tool configurations."
    },
    apps: {
      facebook: {
        enabled: false,
        connected: false,
        label: "Facebook",
        description: "Connect Meta pages, campaigns, and engagement signals into the dashboard."
      },
      linkedin: {
        enabled: false,
        connected: false,
        label: "LinkedIn",
        description: "Connect LinkedIn recruiting, posting, and professional outreach workflows."
      },
      spacemail: {
        enabled: false,
        connected: false,
        label: "SpaceMail Email",
        description: "Connect mailbox automation and message routing for the hiring dashboard."
      }
    }
  },
  updatedAt: null
};

const deriveUsername = (accountSettings = {}, profile = {}) => {
  const explicitUsername = clampText(profile.username, 80).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (explicitUsername) return explicitUsername;
  const email = normalizeEmail(accountSettings.email);
  if (email.includes("@")) return email.split("@")[0];
  const fullName = clampText(accountSettings.fullName, 80).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return fullName || "dashboard-admin";
};

const sanitizeDisplayPreferences = (input = {}, current = defaultSettings.accountSettings.displayPreferences) => ({
  defaultView: allowedViews.has(input.defaultView) ? input.defaultView : current.defaultView,
  density: allowedDensity.has(input.density) ? input.density : current.density,
  accent: allowedAccent.has(input.accent) ? input.accent : current.accent,
  theme: allowedTheme.has(input.theme) ? input.theme : (current.theme || "studio")
});

const sanitizeNotificationPreferences = (input = {}, current = defaultSettings.accountSettings.notificationPreferences) => ({
  inApp: Boolean(input.inApp ?? current.inApp),
  emailAlerts: Boolean(input.emailAlerts ?? current.emailAlerts),
  newApplications: Boolean(input.newApplications ?? current.newApplications),
  newMessages: Boolean(input.newMessages ?? current.newMessages),
  productUpdates: Boolean(input.productUpdates ?? current.productUpdates)
});

const sanitizePlugins = (input = {}, current = defaultSettings.plugins) => Object.fromEntries(
  pluginKeys.map((key) => [key, Boolean(input[key] ?? current[key])])
);

const sanitizeMcp = (input = {}, current = defaultSettings.mcp) => ({
  enabled: Boolean(input.enabled ?? current.enabled),
  connected: Boolean(input.connected ?? current.connected),
  serverLabel: defaultSettings.mcp.serverLabel,
  proxyPath: clampText(input.proxyPath ?? current.proxyPath, 500) || current.proxyPath,
  facebookAuthPath: clampText(input.facebookAuthPath ?? current.facebookAuthPath, 500) || current.facebookAuthPath,
  linkedinAuthPath: clampText(input.linkedinAuthPath ?? current.linkedinAuthPath, 500) || current.linkedinAuthPath,
  endpoint: defaultMcpEndpoint,
  apiKey: "",
  permissions: allowedPermissions.has(input.permissions) ? input.permissions : current.permissions
});

const sanitizeIntegrations = (input = {}, current = defaultSettings.integrations, mcpSource = defaultSettings.mcp) => {
  const currentMcp = sanitizeMcp(mcpSource, defaultSettings.mcp);
  const provider = "roxanneMCP server";
  const hubLabel = clampText(input.mcpConfigurations?.hubLabel ?? current.mcpConfigurations.hubLabel, 160) || current.mcpConfigurations.hubLabel;
  const notes = clampText(input.mcpConfigurations?.notes ?? current.mcpConfigurations.notes, 500) || current.mcpConfigurations.notes;

  return {
    mcpConfigurations: {
      provider,
      enabled: Boolean(currentMcp.enabled),
      hubLabel,
      endpoint: defaultMcpEndpoint,
      notes
    },
    apps: {
      facebook: {
        ...current.apps.facebook,
        enabled: false,
        connected: false,
        label: "Facebook",
        description: current.apps.facebook.description
      },
      linkedin: {
        ...current.apps.linkedin,
        enabled: false,
        connected: false,
        label: "LinkedIn",
        description: current.apps.linkedin.description
      },
      spacemail: {
        ...current.apps.spacemail,
        enabled: false,
        connected: false,
        label: "SpaceMail Email",
        description: current.apps.spacemail.description
      }
    }
  };
};

const normalizeAccountSettingsRecord = (record = {}, fallback = defaultSettings.accountSettings) => {
  const base = {
    ...fallback,
    ...record,
    notificationPreferences: sanitizeNotificationPreferences(record.notificationPreferences || {}, fallback.notificationPreferences),
    displayPreferences: sanitizeDisplayPreferences(record.displayPreferences || {}, fallback.displayPreferences)
  };
  const fullName = clampText(base.fullName, 120) || fallback.fullName;
  const email = normalizeEmail(base.email || fallback.email);

  return {
    id: cleanText(base.id) || fallback.id,
    userId: cleanText(base.userId) || fallback.userId,
    fullName,
    email: email || fallback.email,
    phone: clampText(base.phone, 40),
    role: clampText(base.role, 120),
    avatarUrl: clampText(base.avatarUrl, 500),
    notificationPreferences: sanitizeNotificationPreferences(base.notificationPreferences, fallback.notificationPreferences),
    displayPreferences: sanitizeDisplayPreferences(base.displayPreferences, fallback.displayPreferences),
    createdAt: base.createdAt || fallback.createdAt || null,
    updatedAt: base.updatedAt || fallback.updatedAt || null
  };
};

const syncLegacySettings = (settings) => {
  const accountSettings = normalizeAccountSettingsRecord(settings.accountSettings, defaultSettings.accountSettings);
  const username = deriveUsername(accountSettings, settings.profile || {});
  const plugins = sanitizePlugins(settings.plugins || {}, defaultSettings.plugins);
  const baseMcp = sanitizeMcp(settings.mcp || {}, defaultSettings.mcp);
  const integrations = sanitizeIntegrations(settings.integrations || {}, defaultSettings.integrations, baseMcp);
  const mcp = sanitizeMcp({
    ...baseMcp,
    enabled: settings.mcp?.enabled ?? integrations.mcpConfigurations.enabled,
    connected: settings.mcp?.connected ?? false,
    serverLabel: defaultSettings.mcp.serverLabel,
    proxyPath: settings.mcp?.proxyPath ?? defaultSettings.mcp.proxyPath,
    endpoint: defaultMcpEndpoint,
    apiKey: "",
    permissions: settings.mcp?.permissions ?? defaultSettings.mcp.permissions
  }, defaultSettings.mcp);

  const syncedIntegrations = sanitizeIntegrations(integrations, defaultSettings.integrations, mcp);

  return {
    ...settings,
    accountSettings,
    profile: {
      username,
      displayName: clampText(settings.profile?.displayName, 120) || accountSettings.fullName,
      email: normalizeEmail(settings.profile?.email || accountSettings.email) || accountSettings.email,
      avatarUrl: clampText(settings.profile?.avatarUrl ?? accountSettings.avatarUrl, 500)
    },
    preferences: {
      defaultView: sanitizeDisplayPreferences(settings.preferences || {}, accountSettings.displayPreferences).defaultView,
      density: sanitizeDisplayPreferences(settings.preferences || {}, accountSettings.displayPreferences).density,
      accent: sanitizeDisplayPreferences(settings.preferences || {}, accountSettings.displayPreferences).accent,
      theme: sanitizeDisplayPreferences(settings.preferences || {}, accountSettings.displayPreferences).theme
    },
    plugins,
    mcp,
    integrations: syncedIntegrations,
    updatedAt: accountSettings.updatedAt || settings.updatedAt || null
  };
};

// Reads and parses the settings file. Never replaces it:
//  - missing file: created from defaults only in development or when
//    DASHBOARD_SETTINGS_ALLOW_INIT=1; otherwise SettingsUnavailableError.
//  - malformed JSON: SettingsUnavailableError (production) or in-memory
//    defaults with a warning (development). The file is left untouched in
//    both cases so the original can be repaired, and writes are refused
//    until it is (see assertWritable), so account data cannot be reset.
let lastMalformedWarning = 0;
const loadRawSettings = () => {
  let text;
  try {
    text = fs.readFileSync(settingsPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { state: "missing" };
    throw new SettingsUnavailableError(`Dashboard settings could not be read (${err.code || err.message}).`);
  }
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
    return { state: "ok", raw };
  } catch (err) {
    return { state: "malformed", error: err.message };
  }
};

const readSettingsFile = () => {
  const seededDefault = syncLegacySettings({ ...defaultSettings });
  const loaded = loadRawSettings();

  if (loaded.state === "missing") {
    if (!allowInit) {
      throw new SettingsUnavailableError(`Dashboard settings file not found at ${settingsPath}. It is not recreated automatically in production.`);
    }
    writeSettingsFile(seededDefault, { allowCreate: true });
    return seededDefault;
  }

  if (loaded.state === "malformed") {
    const message = `Dashboard settings file ${settingsPath} is not valid JSON (${loaded.error}); it has been left unchanged.`;
    if (isProduction) throw new SettingsUnavailableError(message);
    if (Date.now() - lastMalformedWarning > 60000) {
      lastMalformedWarning = Date.now();
      console.warn(`[settings] warning: ${message} Using defaults in memory only.`);
    }
    return seededDefault;
  }

  {
    const raw = loaded.raw;
    const legacyFallback = {
      ...seededDefault.accountSettings,
      fullName: clampText(raw.accountSettings?.fullName || raw.profile?.displayName || seededDefault.profile.displayName, 120),
      email: normalizeEmail(raw.accountSettings?.email || raw.profile?.email || seededDefault.profile.email),
      avatarUrl: clampText(raw.accountSettings?.avatarUrl || raw.profile?.avatarUrl || seededDefault.profile.avatarUrl, 500),
      displayPreferences: sanitizeDisplayPreferences({
        defaultView: raw.accountSettings?.displayPreferences?.defaultView || raw.preferences?.defaultView,
        density: raw.accountSettings?.displayPreferences?.density || raw.preferences?.density,
        accent: raw.accountSettings?.displayPreferences?.accent || raw.preferences?.accent,
        theme: raw.accountSettings?.displayPreferences?.theme || raw.preferences?.theme
      }, seededDefault.accountSettings.displayPreferences),
      notificationPreferences: sanitizeNotificationPreferences(raw.accountSettings?.notificationPreferences || {}, seededDefault.accountSettings.notificationPreferences),
      phone: clampText(raw.accountSettings?.phone, 40),
      role: clampText(raw.accountSettings?.role, 120),
      createdAt: raw.accountSettings?.createdAt || raw.updatedAt || null,
      updatedAt: raw.accountSettings?.updatedAt || raw.updatedAt || null
    };

    const legacyServiceEnabled = Boolean(
      raw.integrations?.apps?.facebook?.enabled ||
      raw.integrations?.apps?.linkedin?.enabled ||
      raw.integrations?.apps?.spacemail?.enabled
    );
    const legacyServiceConnected = Boolean(
      raw.integrations?.apps?.facebook?.connected ||
      raw.integrations?.apps?.linkedin?.connected ||
      raw.integrations?.apps?.spacemail?.connected
    );
    const rawMcp = raw.mcp || {
      enabled: raw.integrations?.mcpConfigurations?.enabled ?? legacyServiceEnabled,
      connected: legacyServiceConnected,
      serverLabel: raw.integrations?.mcpConfigurations?.provider,
      proxyPath: raw.mcp?.proxyPath,
      facebookAuthPath: raw.mcp?.facebookAuthPath,
      linkedinAuthPath: raw.mcp?.linkedinAuthPath,
      endpoint: raw.integrations?.mcpConfigurations?.endpoint,
      permissions: raw.integrations?.mcpConfigurations?.permissions
    };

    return syncLegacySettings({
      accountSettings: normalizeAccountSettingsRecord(raw.accountSettings || legacyFallback, legacyFallback),
      profile: raw.profile || seededDefault.profile,
      preferences: raw.preferences || seededDefault.preferences,
      plugins: sanitizePlugins(raw.plugins || {}, seededDefault.plugins),
      mcp: sanitizeMcp(rawMcp, seededDefault.mcp),
      integrations: sanitizeIntegrations(raw.integrations || {}, seededDefault.integrations, sanitizeMcp(rawMcp, seededDefault.mcp)),
      updatedAt: raw.updatedAt || legacyFallback.updatedAt || null
    });
  }
};

// The existing file must be valid before it may be replaced.
const assertWritable = ({ allowCreate = false } = {}) => {
  const loaded = loadRawSettings();
  if (loaded.state === "malformed") {
    throw new SettingsUnavailableError(`Refusing to overwrite ${settingsPath}: the existing file is not valid JSON (${loaded.error}). Repair or restore it first.`);
  }
  if (loaded.state === "missing" && !(allowCreate && allowInit)) {
    throw new SettingsUnavailableError(`Refusing to create ${settingsPath}: the settings file is missing.`);
  }
};

const validateSettingsForWrite = (settings) => {
  const json = JSON.stringify(settings, null, 2);
  const parsed = JSON.parse(json);
  if (!parsed.accountSettings || !isEmail(parsed.accountSettings.email) || !cleanText(parsed.accountSettings.fullName)) {
    throw new Error("Refusing to write dashboard settings without a valid account email and name.");
  }
  return `${json}\n`;
};

// Atomic replace: write a temp file in the same directory (same filesystem),
// fsync it, then rename over the original. A crash leaves either the old or
// the new file, never a partial one. The original file mode is preserved
// (0600 for a new file, since it holds account details).
const writeSettingsFile = (settings, options = {}) => {
  assertWritable(options);
  const body = validateSettingsForWrite(syncLegacySettings(settings));
  let mode = 0o600;
  try { mode = fs.statSync(settingsPath).mode & 0o777; } catch { /* new file */ }
  const tmpPath = path.join(dataDir, `.${path.basename(settingsPath)}.${process.pid}.${Date.now()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", mode);
    fs.writeFileSync(fd, body, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, settingsPath);
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  try {
    const dirFd = fs.openSync(dataDir, "r");
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch { /* directory fsync is not supported on every platform (e.g. Windows) */ }
};

// Fail fast at startup in production if the settings file is missing or
// unreadable, instead of discovering it on the first dashboard request.
if (isProduction) {
  try {
    readSettingsFile();
  } catch (err) {
    console.error(`[settings] FATAL: ${err.message}`);
    console.error("[settings] Refusing to start. Restore the file from /var/heya/backups, or set DASHBOARD_SETTINGS_ALLOW_INIT=1 for a first install only.");
    process.exit(1);
  }
}

const sanitizeAccountSettingsInput = (payload = {}, current = readSettingsFile().accountSettings) => {
  const nextEmail = normalizeEmail(payload.email ?? current.email);
  if (!nextEmail || !isEmail(nextEmail)) {
    throw new Error("A valid email address is required.");
  }

  const nextFullName = clampText(payload.fullName ?? current.fullName, 120);
  if (!nextFullName) {
    throw new Error("Full name is required.");
  }

  const nextAvatarUrl = clampText(payload.avatarUrl ?? current.avatarUrl, 500);
  if (!isSafeAvatarUrl(nextAvatarUrl)) {
    throw new Error("Avatar URL must be a valid image URL or site path.");
  }

  const timestamp = new Date().toISOString();
  return normalizeAccountSettingsRecord({
    ...current,
    fullName: nextFullName,
    email: nextEmail,
    phone: clampText(payload.phone ?? current.phone, 40),
    role: clampText(payload.role ?? current.role, 120),
    avatarUrl: nextAvatarUrl,
    notificationPreferences: sanitizeNotificationPreferences(payload.notificationPreferences || {}, current.notificationPreferences),
    displayPreferences: sanitizeDisplayPreferences(payload.displayPreferences || {}, current.displayPreferences),
    createdAt: current.createdAt || timestamp,
    updatedAt: timestamp
  }, current);
};

const sanitizeSettingsInput = (payload = {}) => {
  const safe = readSettingsFile();
  const hasAccountPatch = Boolean(payload.accountSettings || payload.profile || payload.preferences);
  const accountSettings = hasAccountPatch
    ? sanitizeAccountSettingsInput({
        ...(payload.accountSettings || {}),
        fullName: payload.accountSettings?.fullName ?? payload.profile?.displayName,
        email: payload.accountSettings?.email ?? payload.profile?.email,
        avatarUrl: payload.accountSettings?.avatarUrl ?? payload.profile?.avatarUrl,
        displayPreferences: {
          defaultView: payload.accountSettings?.displayPreferences?.defaultView ?? payload.preferences?.defaultView,
          density: payload.accountSettings?.displayPreferences?.density ?? payload.preferences?.density,
          accent: payload.accountSettings?.displayPreferences?.accent ?? payload.preferences?.accent,
          theme: payload.accountSettings?.displayPreferences?.theme ?? payload.preferences?.theme
        }
      }, safe.accountSettings)
    : safe.accountSettings;

  const mcp = sanitizeMcp(payload.mcp || {}, safe.mcp || defaultSettings.mcp);

  return syncLegacySettings({
    accountSettings,
    profile: {
      ...safe.profile,
      ...(payload.profile || {})
    },
    preferences: sanitizeDisplayPreferences(payload.preferences || {}, safe.preferences || defaultSettings.preferences),
    plugins: sanitizePlugins(payload.plugins || {}, safe.plugins || defaultSettings.plugins),
    mcp,
    integrations: sanitizeIntegrations(payload.integrations || {}, safe.integrations || defaultSettings.integrations, mcp),
    updatedAt: accountSettings.updatedAt
  });
};

const getDashboardSettings = () => readSettingsFile();

const updateDashboardSettings = (payload = {}) => {
  const next = sanitizeSettingsInput(payload);
  writeSettingsFile(next);
  return next;
};

const getAccountSettings = () => readSettingsFile().accountSettings;

const updateAccountSettings = (payload = {}) => {
  const current = readSettingsFile();
  const accountSettings = sanitizeAccountSettingsInput(payload, current.accountSettings);
  const next = syncLegacySettings({
    ...current,
    accountSettings,
    updatedAt: accountSettings.updatedAt
  });
  writeSettingsFile(next);
  return {
    accountSettings: next.accountSettings,
    settings: next
  };
};

export const dashboardSettingsStore = {
  getDashboardSettings,
  updateDashboardSettings,
  getAccountSettings,
  updateAccountSettings,
  settingsPath
};

export default dashboardSettingsStore;
