import axios from 'axios';
import { financialPayload } from '../utils/financial';
import { clearAuthSession, getAuthToken } from '../utils/authStorage';
import { isCustomerFinanceWrite, notifyCustomerFinancesChanged } from './customerFinanceEvents';

const API_URL = import.meta.env.VITE_API_URL || '/api';

const client = axios.create({
  baseURL: API_URL,
  timeout: 30000,
  withCredentials: true,
});

// Add auth token automatically
client.interceptors.request.use(
  (config) => {
    if (config.data && typeof config.data === 'object' && !(config.data instanceof FormData)) {
      config.data = financialPayload(config.data);
    }
    const token = getAuthToken();

    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }

    return config;
  },
  (error) => Promise.reject(error)
);

// Handle unauthorized responses
client.interceptors.response.use(
  (response) => {
    // A confirmed payment, sale, edit or return changes what customers owe: refresh every
    // screen and cache that shows it (see customerFinanceEvents).
    if (isCustomerFinanceWrite(response.config?.method, response.config?.url)) {
      notifyCustomerFinancesChanged();
    }
    return response;
  },
  (error) => {
    if (error.response && error.response.status === 401) {
      clearAuthSession();
      window.location.href = '/login';
    }

    return Promise.reject(error);
  }
);

export default client;

