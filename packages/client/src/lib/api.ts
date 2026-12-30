import { networkErrorMessage } from './networkError';

const BASE_URL = '/api';

/** Thrown for every non-2xx response so callers can branch on `status`. */
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

interface FetchOptions extends RequestInit {
  skipAuth?: boolean;
  onUploadProgress?: (fraction: number) => void;
}

// fetch has no upload progress events. Only confirmed multipart uploads opt into
// XHR; they still share the normal auth headers, status handling and error messages.
function sendForm(url: string, method: string, headers: Record<string, string>, form: FormData, progress: (fraction: number) => void): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.upload.onprogress = e => { if (e.lengthComputable && e.total) progress(e.loaded / e.total); };
    xhr.upload.onload = () => progress(1);
    xhr.onload = () => resolve(new Response(xhr.responseText || null, { status: xhr.status }));
    xhr.onerror = xhr.onabort = xhr.ontimeout = () => reject(new Error('Upload interrupted'));
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.send(form);
  });
}

export async function apiFetch<T>(path: string, options: FetchOptions = {}): Promise<T> {
  const { skipAuth, onUploadProgress, ...fetchOptions } = options;

  const headers: Record<string, string> = {
    ...(fetchOptions.headers as Record<string, string>),
  };

  // Let browser set Content-Type for FormData (multipart/form-data with boundary)
  if (!(fetchOptions.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }

  if (!skipAuth) {
    const token = localStorage.getItem('token');
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
  }

  let response: Response;
  try {
    const url = `${BASE_URL}${path}`;
    response = await (onUploadProgress && fetchOptions.body instanceof FormData
      ? sendForm(url, fetchOptions.method || 'POST', headers, fetchOptions.body, onUploadProgress)
      : fetch(url, { ...fetchOptions, headers }));
  } catch (err) {
    const message = networkErrorMessage(err);
    if (message === null) throw err; // a deliberate abort stays an abort
    throw new ApiError(message, 0);
  }

  if (response.status === 401 && !skipAuth) {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    window.location.href = '/login';
    throw new ApiError('Authentication required', 401);
  }

  if (response.status === 403) {
    const data = await response.json();
    const msg = data.message || data.error || 'You do not have permission to perform this action';
    window.dispatchEvent(new CustomEvent('permission-denied', { detail: msg }));
    throw new ApiError(msg, 403);
  }

  let data: { error?: string } & Record<string, unknown>;
  try { data = await response.json(); }
  catch { throw new ApiError(`Request failed with status ${response.status}`, response.status); }

  if (!response.ok) {
    throw new ApiError(data.error || `Request failed with status ${response.status}`, response.status);
  }

  return data as T;
}
