import type { RoleProjection, Space } from './ui-policy';

export type NavigationItem = {
  id: 'overview' | Space | 'admin';
  label: string;
  href: string;
  space: Space;
};

const navigationItems: NavigationItem[] = [
  { id: 'overview', label: '总览', href: '/app', space: 'internal' },
  { id: 'customer', label: '客户空间', href: '/app/customer', space: 'customer' },
  { id: 'internal', label: '运营空间', href: '/app/internal', space: 'internal' },
  { id: 'admin', label: '机构管理', href: '/app/internal/org-admin', space: 'internal' },
  { id: 'platform', label: '平台空间', href: '/app/platform', space: 'platform' }
];

const visibleSpacesByProjection: Record<RoleProjection, Array<NavigationItem['id']>> = {
  customer: ['customer'],
  operator: ['overview', 'internal'],
  reviewer: ['overview', 'internal'],
  org_admin: ['overview', 'internal', 'admin'],
  platform_admin: ['overview', 'platform']
};

export function getNavigationItems(projection: RoleProjection): NavigationItem[] {
  const allowedIds = visibleSpacesByProjection[projection];
  return navigationItems.filter((item) => allowedIds.includes(item.id));
}

export function canNavigateTo(space: Space, projection: RoleProjection): boolean {
  return getNavigationItems(projection).some((item) => item.space === space);
}
