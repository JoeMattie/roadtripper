/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 'tomtom' enables traffic-aware routing through the /api/tomtom proxy. Empty = OSRM only. */
  readonly VITE_TRAFFIC_ROUTING?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
