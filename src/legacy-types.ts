export type LicenseRecord = {
  uid: string;
  deviceId: string;
  plan: "annual" | "lifetime";
  status: "active";
  activatedAt: string;
  expiresAt: string | null;
  lastOrderId: string;
};

export type TrialRecord = {
  uid: string;
  deviceId: string;
  startedAt: string;
  expiresAt: string;
  createdAt: string;
};
