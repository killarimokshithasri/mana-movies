export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function parseResponse(res) {
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    throw new ApiError((data && data.error) || `Request failed (${res.status})`, res.status);
  }
  return data;
}

function query(params) {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') search.set(key, value);
  });
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export const api = {
  listMovies(params = {}) {
    return fetch(`/api/movies${query(params)}`, { credentials: 'same-origin' }).then(parseResponse);
  },
  getMovie(id) {
    return fetch(`/api/movies/${encodeURIComponent(id)}`, { credentials: 'same-origin' }).then(parseResponse);
  },
  session() {
    return fetch('/api/admin/session', { credentials: 'same-origin' }).then(parseResponse);
  },
  login(username, password) {
    return fetch('/api/admin/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    }).then(parseResponse);
  },
  logout() {
    return fetch('/api/admin/logout', { method: 'POST', credentials: 'same-origin' }).then(parseResponse);
  },
  stats() {
    return fetch('/api/admin/stats', { credentials: 'same-origin' }).then(parseResponse);
  },
  adminMovies(params = {}) {
    return fetch(`/api/admin/movies${query(params)}`, { credentials: 'same-origin' }).then(parseResponse);
  },
  adminUploads() {
    return fetch('/api/admin/uploads', { credentials: 'same-origin' }).then(parseResponse);
  },
  adminLogs(params = {}) {
    return fetch(`/api/admin/logs${query(params)}`, { credentials: 'same-origin' }).then(parseResponse);
  },
  adminMovie(id) {
    return fetch(`/api/admin/movies/${encodeURIComponent(id)}`, { credentials: 'same-origin' }).then(parseResponse);
  },
  setStatus(id, status) {
    return fetch(`/api/admin/movies/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status })
    }).then(parseResponse);
  },
  deleteMovie(id) {
    return fetch(`/api/admin/movies/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'same-origin'
    }).then(parseResponse);
  },
  changePassword(currentPassword, newPassword) {
    return fetch('/api/admin/password', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword })
    }).then(parseResponse);
  },
  changeUsername(currentPassword, username) {
    return fetch('/api/admin/username', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, username })
    }).then(parseResponse);
  }
};

/**
 * Upload a movie with real progress reporting (XHR is used because fetch
 * cannot report upload progress for multipart bodies).
 */
export function saveMovie({ id, formData, onProgress }) {
  const url = id ? `/api/admin/movies/${encodeURIComponent(id)}` : '/api/admin/movies';
  const method = id ? 'PUT' : 'POST';

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    xhr.withCredentials = true;

    if (onProgress) {
      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable && event.total > 0) {
          onProgress(Math.min(0.99, event.loaded / event.total));
        }
      });
    }

    xhr.addEventListener('load', () => {
      let data = null;
      if (xhr.responseText) {
        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          data = null;
        }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (onProgress) onProgress(1);
        resolve(data);
      } else {
        reject(new ApiError((data && data.error) || `Upload failed (${xhr.status})`, xhr.status));
      }
    });

    xhr.addEventListener('error', () => {
      reject(new ApiError('Network error while uploading. Please check your connection and try again.', 0));
    });

    xhr.addEventListener('abort', () => {
      reject(new ApiError('Upload cancelled.', 0));
    });

    xhr.send(formData);
  });
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
