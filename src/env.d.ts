interface Env {
  ROOT_API_KEY?: string;
  INTERNAL_SIGNING_SECRET?: string;
  FALLBACK_FORWARD_ADDRESS?: string;
}

declare namespace Cloudflare {
  interface Env {
    ROOT_API_KEY?: string;
    INTERNAL_SIGNING_SECRET?: string;
    FALLBACK_FORWARD_ADDRESS?: string;
  }
}
