# Electron image uploads

Select or drop one image or a batch. Each successful image has its own URL, dimensions, byte size, format, edge color (`blurColor`) and tiny WebP placeholder (`blurDataUrl`). Use these immediately while the full-resolution preview decodes. Enable `includeBlurHash` for a BlurHash string and `variantWidths` for responsive URLs. The source file stays untouched.

| Mode | Electron dependencies | Where images go |
| --- | --- | --- |
| `remote` | `img-upload-kit` and your renderer peers | The renderer sends files to your authenticated HTTPS API. Install Sharp on that server. |
| `local` | Also install `sharp` as a production dependency | A utility process optimizes images offline. Main stores the library under the app profile. |
| `both` | Same as local | Choose a destination per operation. Upload saved images manually or opt in to automatic sync. |

## Try the sample from source

Use Node 24, a matching native architecture and a checkout with the repository dependencies installed. From the repository root run these commands. The sample installs the freshly packed library, including its public exports.

```sh
npm run build
npm pack
node examples/electron/stage.mjs
cd examples/electron
npm install
node node_modules/electron/install.js
npm start
```

The example starts locally, with uploads disabled. Select images, close the app and reopen it. Try the other pickers with `npm start -- --renderer=vue`, `--renderer=angular` or `--renderer=vanilla`. The React and Vue pickers mount their framework components. The Angular example uses a signal and a native file input. All four share a gallery and uploader. Each file can fail independently.

## Add to an existing app

Install with `npm install img-upload-kit@^2.4.0` or use the tarball built above. Run the installed CLI from the app directory.

```sh
npx img-upload-kit init --electron both --framework react --packager builder --scaffold --dry-run
npx img-upload-kit init --electron both --framework react --packager builder --scaffold --yes
npx img-upload-kit doctor
npx img-upload-kit validate
```

Choose `--framework react|vue|angular|client` and `--packager builder|forge`. Use `client` for a vanilla renderer. Use `--cwd` for a particular app in a monorepo. The CLI writes a profile and starter modules in the app. It preserves existing, different files. Connect the generated entries to your host and merge the native unpack recipe into your actual packaging configuration. Review warnings even when validation passes. Static checks cannot prove a dynamic build is safe or complete.

## Process boundaries

| Import | Purpose |
| --- | --- |
| `img-upload-kit/electron` | Shared types, channel name and ID check |
| `img-upload-kit/electron/main` | Main library, sender validation, queue, storage and utility process helpers |
| `img-upload-kit/electron/preload` | Named operations for contextBridge |
| `img-upload-kit/electron/renderer` | File uploader and local deletion adapter |
| `img-upload-kit/client` | Browser uploads to a remote server |

1. Before ready, acquire a single-instance lock and register the application scheme and `iuk-media` as standard, secure schemes. Keep the profile private to this app. Use a dedicated session for trusted pages.
2. After ready, create a window with sandbox and context isolation enabled, Node integration disabled and a bundled preload. Block navigation, new windows and unexpected permissions. Restrict CSP to the app assets, media scheme and explicitly selected HTTPS origins.
3. In main, call `createDesktopLibrary` with an absolute root, an authenticated owner callback, processing settings and `utilityProcessor(() => utilityProcess.fork(workerPath))`. Use a stable non-secret owner ID. Return undefined when signed out. Never take owner, filesystem paths, endpoints or credentials from the renderer.
4. Pass the library to `registerImageHandlers`. Require the exact window ID and full trusted document URL. The helper checks the main frame. Route `iuk-media` to `library.media(request.url)` in that session. Return 404 on denial. Send the channel's `:changed` notification to trusted windows from the library's `changed` callback. Dispose the handlers on shutdown.
5. Expose only `createImageBridge(ipcRenderer)` as `window.images` via contextBridge. Pass each worker message to `processDesktopImage` and return its image. See [the complete example](../examples/electron/main.ts) and the companion preload and worker entries.
6. In the renderer, pass the uploader and customDeleter to the existing UI or call them directly. Reload the gallery with `bridge.list()` and unsubscribe from change notifications on unmount.

```ts
import type { DesktopBridge } from 'img-upload-kit/electron';
import { createElectronUploader } from 'img-upload-kit/electron/renderer';

export async function saveSelection(bridge: DesktopBridge, files: FileList) {
  const { uploader } = createElectronUploader(bridge);
  const results = [];
  for (const file of Array.from(files)) {
    try {
      const image = await uploader(file, { quality: 85, outputFormat: 'webp' });
      results.push({ file: file.name, image });
    } catch (error) {
      results.push({ file: file.name, error });
    }
  }
  return results;
}
```

The local adapter accepts an AbortSignal. Progress reports file read and commit milestones. Use bounded batches to limit memory. Defaults are 10 MiB per input, 64 MiB queued, 32 jobs and one active utility process per library. Align any overrides across renderer, preload and main. The default uploader accepts JPEG, PNG, WebP and AVIF and validates the bytes and metadata. GIF requires a preset that explicitly allows it. The desktop route disables SVG. Use the main `presets` allowlist for renderer-selected presets. Set crop, focal point, dimensions, frame limits and variants in trusted processing settings.

Quality 85 and WebP are the sample defaults. AVIF, JPEG and PNG are also selectable. Quality is an encoder setting. Results depend on the input and the optimizer's size guard. Render the format and dimensions actually returned. Keep originals separately if future edits require them.

## Remote processing

Use `uploadAsset` for direct or presigned upload, `uploadResumable` for chunks or `uploadMultipart` for parts. Allow the exact custom origin on the API and storage CORS rules. Set credentials in the trusted session for the correct origin only. Apply authorization, size limits, quotas, validation and rate limits on the server. Never ship provider keys in the app.

For processed multipart images, configure `createMultipartUploadHandler({ storage, imageUploader })` with private staging and a separate output namespace. The handler validates the completed bytes, calls the uploader and attempts staging cleanup. Use a staging retention policy for interrupted operations. Read `result.image` for the optimized result. Omitting `imageUploader` preserves the storage-only response.

## Manual and automatic sync

Pass a main-process `SyncTransport` to the library. Manual upload uses `bridge.upload(id)`. It returns the queued image. Subscribe and list again to see the final state. Automatic upload requires `automatic: () => true` after user consent. Only new local saves are automatically queued. Call `library.refresh()` on sign-in, account or consent change. Refresh the renderer and clear its previous account's previews.

- Persist a non-secret destination ID. Resolve fresh authorization for each attempt. The server must authenticate the owner and bind each job ID to its destination and SHA-256 digest. Atomically store a receipt with the exact optimized bytes and return a stable HTTPS URL without credentials, query or fragment.
- Implement `send` and `lookup` with the provided signal. Return null from lookup only when replay is safe. A lost reply or interrupted send triggers lookup before replay. Without lookup the state becomes `unconfirmed`. Resolve it in trusted host code with `library.reconcile(id, verifiedUrl)` or pass null after confirming absence.
- Use `TransferError('auth')` for a confirmed authentication failure, `'retry'` with a delay in milliseconds for known retryable failures, or `'reject'` for a definitive rejection. Unknown responses are treated as uncertain. Automatic attempts use exponential delays and stop after five failures. Requeue failed items manually.
- `cancel(id)` stops queued work. A send already in progress may have committed remotely. Check its receipt before deletion. Local removal releases references to the local object and variants. Cloud deletion requires a separate authorized backend operation. Sync sends the optimized main file. Generate any cloud variants on the server.

The versioned catalog and media live under `<root>/img-upload-kit`. The default store serializes writes and renames a flushed temporary file. Optional `deduplicate: true` shares identical objects within one owner's library. The last removal releases the files. Opening the library cleans orphan object directories. Use one writer per profile. The store is unencrypted. For upgrades, close the app and back up the entire folder together. Restore the matching catalog and objects together for rollback. A custom `DesktopStore` must preserve all owners, metadata and jobs and commit atomically.

## Test packaging

Keep Electron and Sharp external in the main and utility builds. Bundle preload into a single CommonJS script with Electron external. Ship Sharp and the matching optional `@img` binaries for each CPU and OS outside ASAR. Build on each target OS. Use the example's Builder or Forge configuration. Sign and notarize production releases separately.

From `examples/electron`, run `npm run build` then `npm test` for development, or `npm run builder` then `node verify.mjs builder` for a packaged run. Substitute `forge` for both commands to test Forge. The matrix targets Windows x64, Linux x64 and macOS x64 and arm64 on Electron 43–45.

For the HTTPS fixture set `IUK_TLS_CERT` and `IUK_TLS_KEY` to a test certificate and key for 127.0.0.1 before verification. The verification script starts a temporary loopback server, tests all four remote methods, drops one sync reply and checks manual and automatic sync. Only test launches pin that exact certificate for loopback. For an interactive demo use a trusted certificate, run `node backend.mjs` separately, and set the same random `IUK_DEMO_TOKEN` of at least 24 characters in both processes. Set `IUK_ENDPOINT=https://127.0.0.1:9443` for the app and optionally `IUK_AUTO_SYNC=1`. The fixture uses one demo account and in-memory remote storage. Keep it local to development.
