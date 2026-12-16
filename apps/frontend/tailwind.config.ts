import type { Config } from 'tailwindcss';

const config: Config = {
  content: [
    './app/**/*.{ts,tsx}',
    './src/**/*.{ts,tsx}'
  ],
  theme: {
    extend: {
      colors: {
        canvas: '#F5F7FA',
        ink: '#1F2937',
        muted: '#667085',
        subtle: '#7A8699',
        line: '#DDE3EA',
        brand: '#246BFD',
        'brand-hover': '#1D4ED8',
        'brand-soft': '#EAF2FF',
        'brand-line': '#BFDBFE',
        success: '#15803D',
        'success-soft': '#ECFDF3',
        warning: '#B45309',
        'warning-soft': '#FFF7E6',
        danger: '#B91C1C',
        'danger-soft': '#FEF2F2',
        'neutral-tag': '#F1F5F9'
      },
      boxShadow: {
        panel: '0 1px 2px rgba(15, 23, 42, 0.05)',
        'panel-hover': '0 6px 16px rgba(15, 23, 42, 0.08)'
      },
      borderRadius: {
        panel: '8px'
      }
    }
  },
  plugins: []
};

export default config;
