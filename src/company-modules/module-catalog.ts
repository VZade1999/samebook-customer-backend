// Single source of truth for which features are CORE (always on) and which are
// ADD-ONS a company must connect. Adding a new add-on = one entry here plus
// @RequireModule('<key>') on its controllers.

export interface ModuleDefinition {
  key: string;
  name: string;
  description: string;
  /** Core modules are always enabled and cannot be connected/disconnected. */
  core: boolean;
  /** Commercial plan when connected. Everything is FREE for now. */
  plan: 'INCLUDED' | 'FREE';
  /**
   * Permission names starting with any of these prefixes are only effective
   * while the module is enabled for the user's company.
   */
  permissionPrefixes: string[];
  /** Permissions given to the roles the owner picks while connecting. */
  grantPermissions?: string[];
}

export const MODULE_CATALOG: readonly ModuleDefinition[] = [
  {
    key: 'billing',
    name: 'Billing',
    description:
      'Quotations, invoices, delivery challans, payments, products, customers and warehouses.',
    core: true,
    plan: 'INCLUDED',
    permissionPrefixes: [],
  },
  {
    key: 'attendance',
    name: 'Attendance & Leave',
    description:
      'Punch in/out, shift rules, holidays, monthly calendar, team attendance and leave requests.',
    core: false,
    plan: 'FREE',
    permissionPrefixes: ['attendance.', 'leave.'],
    grantPermissions: ['attendance.view'],
  },
  {
    key: 'tasks',
    name: 'Tasks',
    description:
      'Epics, goals, tasks and subtasks: assign work to colleagues, track progress and follow up so nothing is forgotten.',
    core: false,
    plan: 'FREE',
    permissionPrefixes: ['tasks.'],
    grantPermissions: ['tasks.view', 'tasks.create'],
  },
  {
    key: 'drive',
    name: 'Drive',
    description:
      'A shared company drive: nested folders, files with tags and descriptions, and full version history of every change.',
    core: false,
    plan: 'FREE',
    permissionPrefixes: ['drive.'],
    grantPermissions: ['drive.view', 'drive.create', 'drive.update'],
  },
  {
    key: 'crm',
    name: 'CRM',
    description:
      'Leads and a sales pipeline with follow-ups: enquiries from IndiaMART and your website arrive automatically, and a lead becomes a customer and a quotation in one click.',
    core: false,
    plan: 'FREE',
    permissionPrefixes: ['crm.'],
    grantPermissions: ['crm.view', 'crm.create'],
  },
  {
    key: 'purchases',
    name: 'Purchases',
    description:
      'Suppliers, purchase orders in Indian GST format with approval, goods received straight into stock, supplier bills and payments — with MSME 45-day and GST-credit reminders.',
    core: false,
    plan: 'FREE',
    permissionPrefixes: ['purchases.'],
    grantPermissions: ['purchases.view', 'purchases.create'],
  },
  {
    key: 'accounts',
    name: 'Accounts',
    description:
      'Your books, the Indian way: customer and supplier ledgers with statements to share, cash and bank books, and profit & loss, balance sheet and GST reports — recorded from your invoices, bills and payments by themselves.',
    core: false,
    plan: 'FREE',
    permissionPrefixes: ['accounts.'],
    grantPermissions: ['accounts.view'],
  },
  {
    key: 'ai_agent',
    name: 'AI Assistant',
    description:
      'Ask about your business in plain words and let it do the work: find customers, check stock, make quotations, record payments. It only does what each person is allowed to, and asks for Confirm before anything risky.',
    core: false,
    plan: 'FREE',
    permissionPrefixes: ['ai_agent.'],
    grantPermissions: ['ai_agent.view', 'ai_agent.use'],
  },
  {
    key: 'connect',
    name: 'Chat & Meetings',
    description:
      'Chat with your colleagues one-to-one or in groups, call them one-to-one or as a group (voice or video, with screen sharing), share files, photos, quotations, invoices, customers and tasks, and turn a message into a task — live, inside your company only. Schedule meetings with an agenda, repeats, reminders and a guest link. Everyone in the company gets it.',
    core: false,
    plan: 'FREE',
    permissionPrefixes: ['connect.'],
    // No roles to pick: everyone in the company can chat while it's connected
    // (the owner's rule, 8 Dec 2026). connect.manage stays for Admins.
  },
];

export const CORE_MODULE_KEYS: readonly string[] = MODULE_CATALOG.filter((m) => m.core).map(
  (m) => m.key,
);

export const getModuleDefinition = (key: string): ModuleDefinition | undefined =>
  MODULE_CATALOG.find((m) => m.key === key);

/** Enabled add-on keys + every core key. */
export const withCoreModules = (enabledAddOns: string[]): string[] => [
  ...new Set([...CORE_MODULE_KEYS, ...enabledAddOns]),
];

/**
 * Drops permissions that belong to an add-on the company has not enabled, so a
 * role that holds e.g. attendance.view grants nothing until Attendance is
 * connected. Permissions of core modules and unknown prefixes pass through.
 */
export const filterPermissionsByModules = (
  permissionNames: string[],
  enabledModuleKeys: string[],
): string[] => {
  const enabled = new Set(enabledModuleKeys);
  const blockedPrefixes = MODULE_CATALOG.filter((m) => !m.core && !enabled.has(m.key)).flatMap(
    (m) => m.permissionPrefixes,
  );
  if (!blockedPrefixes.length) return [...permissionNames];
  return permissionNames.filter((p) => !blockedPrefixes.some((prefix) => p.startsWith(prefix)));
};
