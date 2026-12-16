type PasswordPolicyOptions = {
  minimumLength?: number;
};

export function isPasswordPolicySatisfied(
  password: string,
  { minimumLength = 6 }: PasswordPolicyOptions = {}
): boolean {
  return password.length >= minimumLength && /[A-Za-z]/.test(password) && /[0-9]/.test(password);
}

export function getPasswordPolicyError(
  password: string,
  { minimumLength = 6 }: PasswordPolicyOptions = {}
): string | undefined {
  if (password.length < minimumLength) return `密码至少 ${minimumLength} 位。`;
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return '密码需同时包含字母和数字。';
  return undefined;
}
