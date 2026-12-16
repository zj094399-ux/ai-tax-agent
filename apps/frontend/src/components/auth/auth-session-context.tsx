'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { AgencyBootstrap } from '@/lib/agency-api';

export type AuthSessionValue = {
  bootstrap: AgencyBootstrap;
  refresh: () => Promise<AgencyBootstrap>;
};

const AuthSessionContext = createContext<AuthSessionValue | null>(null);

export function AuthSessionProvider({ value, children }: { value: AuthSessionValue; children: ReactNode }) {
  return <AuthSessionContext.Provider value={value}>{children}</AuthSessionContext.Provider>;
}

export function useAuthSession() {
  const value = useContext(AuthSessionContext);
  if (!value) throw new Error('useAuthSession must be used inside AuthenticatedWorkspaceBoundary');
  return value;
}
