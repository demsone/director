// Builds release/Director-darwin-<arch>/Director.app (run via: npm run package:mac)
import { packager } from '@electron/packager';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const [appPath] = await packager({
  dir: root,
  out: path.join(root, 'release'),
  name: 'Director',
  executableName: 'Director',
  appBundleId: 'com.diego.director',
  appCategoryType: 'public.app-category.photography',
  icon: path.join(root, 'build', 'icon'),
  platform: 'darwin',
  arch: process.arch,
  overwrite: true,
  prune: true,
  asar: false,
  // Director can open photos (Lightroom's Edit In, Finder's Open With) without becoming the default
  // app for any of them.
  extendInfo: {
    CFBundleDocumentTypes: [{
      CFBundleTypeName: 'Photo',
      CFBundleTypeRole: 'Editor',
      LSHandlerRank: 'Alternate',
      LSItemContentTypes: ['public.tiff', 'public.jpeg', 'public.png', 'public.heic', 'public.camera-raw-image', 'com.adobe.raw-image', 'com.nikon.raw-image'],
    }],
  },
  // Only the server, the built interface and the desktop entry are shipped.
  ignore: [/^\/src($|\/)/, /^\/public($|\/)/, /^\/release($|\/)/, /^\/build\/(?!icon\.icns)/, /^\/index\.html$/,
    /^\/tsconfig\.json$/, /^\/vite\.config\.ts$/, /^\/data($|\/)/, /\.DS_Store$/],
});
console.log(`Built ${appPath}`);
