// Minimal valid WebAssembly module (magic "\0asm" + version 1)
const MINIMAL_WASM_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

// Minimal valid 1x1 transparent PNG (67 bytes)
const MINIMAL_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

export type WasmProbeStatus = 'allowed' | 'blocked-csp' | 'unsupported';
export type BlobImageProbeStatus = 'allowed' | 'blocked-csp' | 'skipped';

export interface CapabilityWarning {
  id: 'csp-wasm-image' | 'wasm-unsupported' | 'csp-blob-image';
  feature: string;
  message: string;
}

export interface CapabilityCheckResult {
  ok: boolean;
  imageDisplaySupported: boolean;
  wasmStatus: WasmProbeStatus;
  blobImageStatus: BlobImageProbeStatus;
  title: string;
  warnings: CapabilityWarning[];
  hint: string;
}

export interface CheckCapabilitiesOptions {
  probeWasm?: () => Promise<WasmProbeStatus>;
  probeBlobImage?: () => Promise<BlobImageProbeStatus>;
}

async function defaultProbeWasm(): Promise<WasmProbeStatus> {
  if (typeof WebAssembly === 'undefined' || typeof WebAssembly.compile !== 'function') {
    return 'unsupported';
  }
  try {
    await WebAssembly.compile(MINIMAL_WASM_MODULE);
    return 'allowed';
  } catch {
    // MINIMAL_WASM_MODULE is a known-valid 8-byte WebAssembly binary, so compilation
    // failure in a WebAssembly-capable browser indicates CSP blocked WASM execution.
    return 'blocked-csp';
  }
}

async function defaultProbeBlobImage(): Promise<BlobImageProbeStatus> {
  if (
    typeof Image === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return 'skipped';
  }

  const blob = new Blob([MINIMAL_PNG_BYTES], { type: 'image/png' });
  const blobUrl = URL.createObjectURL(blob);

  return new Promise<BlobImageProbeStatus>((resolve) => {
    const img = new Image();
    let settled = false;

    const finish = (status: BlobImageProbeStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      URL.revokeObjectURL(blobUrl);
      resolve(status);
    };

    const timer = setTimeout(() => {
      finish('skipped');
    }, 2000);
    const unrefable = timer as unknown as { unref?: () => void };
    unrefable.unref?.();

    img.onload = () => finish('allowed');
    img.onerror = () => finish('blocked-csp');
    img.src = blobUrl;
  });
}

export async function checkCapabilities(
  opts: CheckCapabilitiesOptions = {}
): Promise<CapabilityCheckResult> {
  const probeWasm = opts.probeWasm ?? defaultProbeWasm;
  const probeBlobImage = opts.probeBlobImage ?? defaultProbeBlobImage;

  const [wasmStatus, blobImageStatus] = await Promise.all([probeWasm(), probeBlobImage()]);

  const warnings: CapabilityWarning[] = [];

  if (wasmStatus === 'blocked-csp') {
    warnings.push({
      id: 'csp-wasm-image',
      feature: 'Image display',
      message:
        'Image display (SIXEL / Kitty / iTerm2) is disabled because the server Content-Security-Policy does not allow WebAssembly (WASM).',
    });
  } else if (wasmStatus === 'unsupported') {
    warnings.push({
      id: 'wasm-unsupported',
      feature: 'Image display',
      message:
        'Image display (SIXEL / Kitty / iTerm2) is disabled because this browser does not support WebAssembly.',
    });
  }

  if (blobImageStatus === 'blocked-csp') {
    warnings.push({
      id: 'csp-blob-image',
      feature: 'Blob image decoding',
      message:
        'Server Content-Security-Policy img-src does not allow blob: URLs, which may block fallback image display.',
    });
  }

  const imageDisplaySupported = wasmStatus === 'allowed';

  if (warnings.length === 0) {
    return {
      ok: true,
      imageDisplaySupported,
      wasmStatus,
      blobImageStatus,
      title: '',
      warnings: [],
      hint: '',
    };
  }

  let title: string;
  let hint: string;

  if (wasmStatus === 'blocked-csp' && blobImageStatus === 'blocked-csp') {
    title = 'Server Content-Security-Policy restricts image display';
    hint =
      "To enable terminal image display, update your server's Content-Security-Policy header to include 'wasm-unsafe-eval' in script-src and blob: in img-src (e.g. script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob:), then reload.";
  } else if (wasmStatus === 'blocked-csp') {
    title = 'Server Content-Security-Policy blocks WebAssembly';
    hint =
      "To enable terminal image display, add 'wasm-unsafe-eval' to script-src in your server's Content-Security-Policy header (e.g. script-src 'self' 'wasm-unsafe-eval'), then reload.";
  } else if (blobImageStatus === 'blocked-csp') {
    title = 'Server Content-Security-Policy blocks blob: images';
    hint =
      "To ensure full image display compatibility, add blob: to img-src in your server's Content-Security-Policy header (e.g. img-src 'self' blob:), then reload.";
  } else {
    title = 'Browser does not support WebAssembly';
    hint = 'Use a browser with WebAssembly enabled to display terminal images.';
  }

  return {
    ok: false,
    imageDisplaySupported,
    wasmStatus,
    blobImageStatus,
    title,
    warnings,
    hint,
  };
}
