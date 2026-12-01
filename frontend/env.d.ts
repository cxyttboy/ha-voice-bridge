/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<{}, {}, any>;
  export default component;
}

interface Window {
  SongloftPlugin?: {
    getAuthToken?: () => string;
    apiGet?: (path: string) => Promise<unknown>;
    apiPost?: (path: string, body?: unknown) => Promise<unknown>;
  };
}
