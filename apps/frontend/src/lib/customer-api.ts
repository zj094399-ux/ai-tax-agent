import { AgencyApiError, type CustomerAnswerSource } from './agency-api';
import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';

export type { CustomerAnswerSource } from './agency-api';

export type CustomerAnswerData = {
  answer: string;
  sources: CustomerAnswerSource[];
  requiresHumanReview: boolean;
  conversationId: string | null;
};

export type CustomerMutationResult = {
  ok?: boolean;
  success?: boolean;
  sessionId?: string;
  response?: string;
  data?: CustomerAnswerData;
  error?: string | null;
  requestId?: string;
  attachment?: {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    ocrStatus?: string;
    reviewStatus?: 'pending' | 'accepted' | 'rejected';
    reviewVersion?: number;
    replacesAttachmentId?: string;
  };
  ticket?: { id: string; status: string; statusLabel?: string };
  businessCase?: { id: string; status: string };
  businessObject?: { id: string; status: string };
};

export function sendCustomerMessage(input: {
  message: string;
  sessionId?: string;
  requestId?: string;
}): Promise<CustomerMutationResult> {
  const { requestId, ...body } = input;
  return customerRequest('/api/chat/messages', body, { requestId });
}

export function requestCustomerHandoff(input: {
  sessionId?: string;
  reason: string;
  priority?: 'normal' | 'high' | 'urgent';
  requestId?: string;
}): Promise<CustomerMutationResult> {
  return customerRequest('/api/tickets', {
    sessionId: input.sessionId,
    type: 'human_handoff',
    reason: input.reason,
    priority: input.priority || 'normal'
  }, { requestId: input.requestId });
}

export function confirmCustomerBusinessObject(
  businessObjectId: string,
  comment = ''
): Promise<CustomerMutationResult> {
  return customerRequest(`/api/business-cases/${encodeURIComponent(businessObjectId)}/customer-confirm`, { comment });
}

export function disputeCustomerBusinessObject(
  businessObjectId: string,
  reason: string
): Promise<CustomerMutationResult> {
  return customerRequest(`/api/business-cases/${encodeURIComponent(businessObjectId)}/customer-dispute`, { reason });
}

export async function uploadCustomerAttachment(
  file: File,
  sessionId: string | undefined,
  onProgress: (progress: number) => void,
  options: {
    replacesAttachmentId?: string;
    purpose?: 'customer_material' | 'execution_receipt';
    taskId?: string;
    idempotencyKey?: string;
  } = {}
): Promise<CustomerMutationResult> {
  if (file.size > 1024 * 1024) {
    throw new AgencyApiError('单个文件不能超过 1 MB', 400, 'ATTACHMENT_SIZE_INVALID');
  }
  if (!['application/pdf', 'image/png', 'image/jpeg'].includes(file.type)) {
    throw new AgencyApiError('仅支持 PDF、PNG 和 JPG 文件', 400, 'ATTACHMENT_TYPE_NOT_ALLOWED');
  }

  onProgress(5);
  const contentBase64 = await readFileBase64(file);
  onProgress(15);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/chat/attachments');
    xhr.withCredentials = true;
    xhr.setRequestHeader('content-type', 'application/json');
    xhr.setRequestHeader('x-request-id', createRequestId());
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      onProgress(Math.min(95, 15 + Math.round((event.loaded / event.total) * 80)));
    };
    xhr.onerror = () => reject(new AgencyApiError('文件上传失败，请检查网络后重试', 0, 'NETWORK_ERROR'));
    xhr.onload = () => {
      const payload = parsePayload(xhr.responseText);
      if (xhr.status < 200 || xhr.status >= 300) {
        const code = payload.error || 'UPLOAD_FAILED';
        const uploadMessage = code === 'ATTACHMENT_STORAGE_NOT_ENABLED'
          ? '资料上传暂未开放，请联系财税人员人工提交。'
          : code === 'ATTACHMENT_SECURITY_CHECK_REJECTED'
            ? '资料未通过安全检查，已转财税人员人工复核，请勿重复提交。'
            : code === 'ATTACHMENT_SECURITY_CHECK_UNAVAILABLE'
              ? '资料安全检查未完成，已转财税人员人工复核，请勿重复提交。'
              : code === 'ATTACHMENT_STORAGE_UNAVAILABLE'
                ? '附件服务暂不可用，已转财税人员人工处理，请勿重复提交。'
          : code === 'INVOICE_SUPPLEMENT_ATTACHMENT_NOT_FOUND'
            ? '原资料已更新，请刷新后重新操作。'
            : code === 'INVOICE_SUPPLEMENT_REPLACEMENT_NOT_ALLOWED'
              ? '该资料当前不需要补传，请刷新后查看最新核对结果。'
          : capacityErrorMessage(code, payload.message || '文件上传失败');
        reject(new AgencyApiError(uploadMessage, xhr.status, code));
        return;
      }
      onProgress(100);
      resolve(payload as CustomerMutationResult);
    };
    xhr.send(JSON.stringify({
      sessionId,
      replacesAttachmentId: options.replacesAttachmentId,
      purpose: options.purpose || 'customer_material',
      taskId: options.taskId,
      idempotencyKey: options.idempotencyKey,
      name: file.name,
      mimeType: file.type,
      contentBase64
    }));
  });
}

export async function downloadCustomerAttachment(attachmentId: string, fileName: string): Promise<void> {
  const authorization = await customerRequest<{
    ok: boolean;
    downloadUrl: string;
    downloadGrant: string;
    expiresAt: string;
  }>(`/api/chat/attachments/${encodeURIComponent(attachmentId)}/download-authorization`, {});
  const response = await fetch(authorization.downloadUrl, {
    method: 'GET',
    credentials: 'same-origin',
    headers: {
      'x-request-id': createCustomerRequestId(),
      'x-attachment-download-grant': authorization.downloadGrant
    }
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string; message?: string };
    throw new AgencyApiError(
      payload.message || '附件下载失败，请刷新后重试',
      response.status,
      payload.error || 'ATTACHMENT_DOWNLOAD_FAILED'
    );
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName || '附件';
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}

async function customerRequest<T = CustomerMutationResult>(
  path: string,
  body: Record<string, unknown>,
  options: { requestId?: string } = {}
): Promise<T> {
  const requestId = options.requestId || createCustomerRequestId();
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': requestId
    },
    body: JSON.stringify(body)
  }, { idempotent: false });
  const payload = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) {
    const code = payload.error || 'REQUEST_FAILED';
    const message = code === 'TASK_TEMPORARILY_UNAVAILABLE'
      ? '当前服务暂不可用，请联系服务机构'
      : capacityErrorMessage(code, payload.message);
    throw new AgencyApiError(message, response.status, code);
  }
  return payload;
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new AgencyApiError('无法读取所选文件', 400, 'ATTACHMENT_READ_FAILED'));
    reader.onload = () => {
      const value = String(reader.result || '');
      resolve(value.includes(',') ? value.slice(value.indexOf(',') + 1) : value);
    };
    reader.readAsDataURL(file);
  });
}

function parsePayload(value: string): Record<string, any> {
  try {
    return JSON.parse(value || '{}') as Record<string, any>;
  } catch {
    return {};
  }
}

export function createCustomerRequestId(): string {
  return globalThis.crypto?.randomUUID?.() || `customer-web-${Date.now()}`;
}

function createRequestId(): string {
  return createCustomerRequestId();
}
