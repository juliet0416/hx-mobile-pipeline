import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('prepare-mobile 仅安装 mobile 与根 workspace，补齐 Metro react 路径并跳过 Electron 下载', () => {
  const action = read('.github/actions/prepare-mobile/action.yml');
  assert.match(action, /ELECTRON_SKIP_BINARY_DOWNLOAD:\s*'1'/);
  assert.match(action, /INSTALL_BACKEND="clonefile"/);
  assert.match(action, /INSTALL_BACKEND="copyfile"/);
  assert.match(action, /bun install --filter mobile --filter "\$ROOT_WORKSPACE" --frozen-lockfile --backend="\$INSTALL_BACKEND"/);
  assert.match(action, /for pkg in react react-dom; do/);
  assert.match(action, /cp -R "node_modules\/\$pkg" "apps\/mobile\/node_modules\/\$pkg"/);
});

test('Android 工作流按环境防抖、ccache key 去逗号、启用缓存与 init script', () => {
  const android = read('.github/workflows/mobile-android-apk.yml');
  assert.match(android, /group:\s*android-apk-\$\{\{.*release_env/);
  assert.match(android, /cancel-in-progress:\s*true/);
  assert.match(android, /ABIS_KEY=\$\(printf '%s' "\$ANDROID_ARCHITECTURES" \| tr ',' '-'\)/);
  assert.match(android, /android-ccache-v1-\$\{\{ runner\.os \}\}-\$\{\{ steps\.android-cache\.outputs\.abis_key \}\}-/);
  assert.doesNotMatch(android, /cache-disabled:\s*true/);
  assert.match(android, /gradle\/actions\/setup-gradle@v4/);
  assert.match(android, /--init-script "\$GITHUB_WORKSPACE\/scripts\/ci\/gradle-speed\.init\.gradle"/);
  assert.match(android, /--build-cache --parallel/);
  assert.match(android, /-PreactNativeArchitectures="\$ANDROID_ARCHITECTURES"/);
  assert.match(android, /-x lintVitalRelease -x lintVitalAnalyzeRelease/);
  assert.match(android, /CI_ANDROID_CCACHE:\s*'1'/);
  assert.match(android, /metro-cache-v1-/);
});

test('iOS 工作流按环境防抖、使用 ccache 与稳定 Pods 缓存，Fastfile 不阻塞 TestFlight', () => {
  const ios = read('.github/workflows/mobile-ios-release.yml');
  const fastfile = read('fastlane/Fastfile');
  assert.match(ios, /group:\s*ios-distribution-\$\{\{.*release_env/);
  assert.match(ios, /cancel-in-progress:\s*true/);
  assert.match(ios, /USE_CCACHE:\s*'1'/);
  assert.match(ios, /path:\s*~\/Library\/Caches\/ccache/);
  assert.match(ios, /ios-ccache-v2-/);
  assert.match(ios, /ios-pods-v2-/);
  assert.doesNotMatch(ios, /key:\s*ios-derived-data-/);
  assert.doesNotMatch(ios, /default:\s*'Mobile app build'/);
  assert.match(fastfile, /changelog != "Mobile app build"/);
  assert.match(fastfile, /REACT_NATIVE_PATH=/);
  assert.match(fastfile, /CCACHE_CONFIGPATH=/);
});
