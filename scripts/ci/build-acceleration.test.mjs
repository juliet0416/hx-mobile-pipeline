import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('prepare-mobile 仅安装 mobile 与根 workspace，macOS 使用 clonefile 且跳过 Electron 下载', () => {
  const action = read('.github/actions/prepare-mobile/action.yml');
  assert.match(action, /ELECTRON_SKIP_BINARY_DOWNLOAD:\s*'1'/);
  assert.match(action, /INSTALL_BACKEND="clonefile"/);
  assert.match(action, /INSTALL_BACKEND="copyfile"/);
  assert.match(action, /bun install --filter mobile --filter "\$ROOT_WORKSPACE" --frozen-lockfile --backend="\$INSTALL_BACKEND"/);
});

test('Android 工作流启用 Gradle/ccache/Metro 缓存、裁剪 ABI、跳过第三方 Lint 并挂载 init script', () => {
  const android = read('.github/workflows/mobile-android-apk.yml');
  assert.doesNotMatch(android, /cache-disabled:\s*true/);
  assert.match(android, /gradle\/actions\/setup-gradle@v4/);
  assert.match(android, /--init-script "\$GITHUB_WORKSPACE\/scripts\/ci\/gradle-speed\.init\.gradle"/);
  assert.match(android, /--build-cache --parallel/);
  assert.match(android, /-PreactNativeArchitectures="\$ANDROID_ARCHITECTURES"/);
  assert.match(android, /-x lintVitalRelease -x lintVitalAnalyzeRelease/);
  assert.match(android, /CI_ANDROID_CCACHE:\s*'1'/);
  assert.match(android, /metro-cache-v1-/);
});

test('iOS 工作流使用 ccache 与稳定 Pods 缓存、双环境并发隔离，Fastfile 不因默认文案阻塞 TestFlight', () => {
  const ios = read('.github/workflows/mobile-ios-release.yml');
  const fastfile = read('fastlane/Fastfile');
  assert.match(ios, /group:\s*ios-distribution-\$\{\{.*release_env/);
  assert.match(ios, /USE_CCACHE:\s*'1'/);
  assert.match(ios, /ios-ccache-v1-/);
  assert.match(ios, /ios-pods-v2-/);
  assert.doesNotMatch(ios, /key:\s*ios-derived-data-/);
  assert.doesNotMatch(ios, /default:\s*'Mobile app build'/);
  assert.match(fastfile, /changelog != "Mobile app build"/);
});
