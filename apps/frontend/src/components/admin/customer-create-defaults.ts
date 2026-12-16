export function defaultCustomerOwner(team: readonly { userId: string }[], currentUserId: string): string {
  return team.some((member) => member.userId === currentUserId) ? currentUserId : '';
}
