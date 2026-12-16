import {
  InvoiceProviderAdapter,
  SandboxProviderAdapter
} from '../../server/providers/adapters.js';

export class LocalMockProviderAdapter extends SandboxProviderAdapter {
  constructor({ domain = 'invoice', settings = {}, ...options } = {}) {
    super({
      ...options,
      domain,
      settings: {
        ...settings,
        [domain]: {
          ...(settings[domain] || {}),
          mode: 'local_mock',
          enabled: false
        }
      }
    });
  }
}

export class ApprovedInvoiceSandboxAdapter extends InvoiceProviderAdapter {
  status() {
    return {
      ...super.status(),
      scope: 'invoice_minimum_closed_loop',
      legalEffect: false
    };
  }
}
