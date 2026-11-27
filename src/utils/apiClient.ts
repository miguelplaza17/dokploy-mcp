import axios, {
  type AxiosError,
  type AxiosInstance,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import { getClientConfig } from "./clientConfig.js";
import type { DokployInstance } from "./instances.js";
import { createLogger } from "./logger.js";

// Extend the config interface to include metadata
interface ExtendedAxiosRequestConfig extends InternalAxiosRequestConfig {
  metadata?: {
    startTime: number;
  };
}

// Create logger instance for axios client
const logger = createLogger("AxiosClient");

/**
 * One axios client per Dokploy instance, created on first use.
 */
const clients = new Map<string, AxiosInstance>();

export function getApiClient(instance: DokployInstance): AxiosInstance {
  const cacheKey = `${instance.name}\u0000${instance.url}`;
  let client = clients.get(cacheKey);
  if (!client) {
    client = createApiClient(instance);
    clients.set(cacheKey, client);
  }
  return client;
}

export function createApiClient(instance: DokployInstance): AxiosInstance {
  const config = getClientConfig();

  // Ensure baseURL includes /api prefix for Dokploy API routes
  const baseURL = `${instance.url.replace(/\/+$/, "")}/api`;

  const apiClient = axios.create({
    baseURL,
    timeout: config.timeout,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...config.customHeaders,
      "x-api-key": instance.apiKey,
    },
  });

  // Request interceptor - Add request timing and logging
  apiClient.interceptors.request.use(
    (config: InternalAxiosRequestConfig) => {
      // Add request timestamp for performance monitoring
      (config as ExtendedAxiosRequestConfig).metadata = { startTime: Date.now() };

      logger.debug("Making API request", {
        instance: instance.name,
        method: config.method?.toUpperCase(),
        url: config.url,
        baseURL: config.baseURL,
        hasData: !!config.data,
      });

      return config;
    },
    (error: AxiosError) => {
      logger.error("Request interceptor error", { error: error.message });
      return Promise.reject(error);
    },
  );

  // Response interceptor - Handle responses and errors with proper logging
  apiClient.interceptors.response.use(
    (response: AxiosResponse) => {
      // Log response time for performance monitoring
      const metadata = (response.config as ExtendedAxiosRequestConfig).metadata;
      const startTime = metadata?.startTime;

      if (startTime) {
        const duration = Date.now() - startTime;
        logger.info("API request completed", {
          instance: instance.name,
          method: response.config.method?.toUpperCase(),
          url: response.config.url,
          status: response.status,
          duration: `${duration}ms`,
        });
      }

      return response;
    },
    (error: AxiosError) => {
      const { response, request, config } = error;

      // Handle different error scenarios with proper logging
      if (response) {
        // Server responded with error status
        handleServerError(response);
      } else if (request) {
        // Request was made but no response received
        handleNetworkError(request, config);
      } else {
        // Something else happened
        handleUnknownError(error);
      }

      return Promise.reject(error);
    },
  );

  return apiClient;
}

// Helper Functions

function handleServerError(response: AxiosResponse): void {
  const { status, data, config } = response;

  const errorContext = {
    status,
    method: config?.method?.toUpperCase(),
    url: config?.url,
    message: data?.message || data?.error || "Unknown server error",
  };

  switch (status) {
    case 401:
      logger.error("Authentication failed - Invalid or expired API key", errorContext);
      break;
    case 403:
      logger.error("Access forbidden - Insufficient permissions", errorContext);
      break;
    case 404:
      logger.error("Resource not found", errorContext);
      break;
    case 422:
      logger.error("Validation error", {
        ...errorContext,
        errors: data?.errors,
      });
      break;
    case 500:
      logger.error("Internal server error", errorContext);
      break;
    default:
      logger.error(`Server error (${status})`, errorContext);
  }
}

function handleNetworkError(
  _request: XMLHttpRequest,
  config: InternalAxiosRequestConfig | undefined,
): void {
  logger.error("Network error - Request failed", {
    method: config?.method?.toUpperCase(),
    url: config?.url || "Unknown URL",
    timeout: config?.timeout || "No timeout set",
    error: "No response received from server",
  });
}

function handleUnknownError(error: AxiosError): void {
  logger.error("Unknown error occurred", {
    error: error.message,
    stack: error.stack,
  });
}
