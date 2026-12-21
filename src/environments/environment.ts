export const API_BASE_URL = 'https://chat-kmie.onrender.com';

export function getBackendUrl(): string {
  return API_BASE_URL.replace(/\/+$/, '');
}

export const environment = {
  backendUrl: getBackendUrl(),
};
