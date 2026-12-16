export const API_BASE = import.meta.env?.VITE_API_URL || '';

let unauthorizedHandler = null;

export function setUnauthorizedHandler(handler) {
  unauthorizedHandler = typeof handler === 'function' ? handler : null;
}

export function getFriendlyStatusMessage(status, data, retryAfter) {
  const serverMsg = data?.error || data?.message;
  if (status === 401) {
    return serverMsg || 'Your session has expired. Please sign in again.';
  }
  if (status === 403) {
    return serverMsg || 'You do not have permission to perform this action.';
  }
  if (status === 404) {
    return serverMsg || 'The requested resource was not found.';
  }
  if (status === 413) {
    return serverMsg || 'Request payload is too large (maximum 16 KB).';
  }
  if (status === 429) {
    if (retryAfter) {
      return serverMsg
        ? `${serverMsg} Please retry in ${retryAfter}s.`
        : `Too many requests. Please wait ${retryAfter}s before trying again.`;
    }
    return serverMsg || 'Too many requests. Please slow down and try again shortly.';
  }
  return serverMsg || `Request failed with status ${status}`;
}

export async function apiClient(endpoint, options = {}) {
  const url = endpoint.startsWith('http')
    ? endpoint
    : (API_BASE ? `${API_BASE}${endpoint}` : endpoint);

  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };

  const config = {
    ...options,
    headers,
    credentials: 'include',
  };

  try {
    const res = await fetch(url, config);
    const data = await res.json().catch(() => null);

    if (!res.ok) {
      const retryAfter = res.headers?.get?.('Retry-After') || null;
      const errorMsg = getFriendlyStatusMessage(res.status, data, retryAfter);
      const error = new Error(errorMsg);
      error.status = res.status;
      error.data = data;
      if (retryAfter) {
        error.retryAfter = retryAfter;
      }

      if (res.status === 401 && unauthorizedHandler && !endpoint.includes('/api/auth/logout')) {
        unauthorizedHandler();
      }

      throw error;
    }

    return data;
  } catch (err) {
    console.error(`API request failed [${options.method || 'GET'} ${endpoint}]: ${err.message}`);
    throw err;
  }
}
