import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backupToOss, describeOssObject, readOssSettings, resolveLatestArtifactName } from './release-oss.mjs';

function downloadProbe(size) {
  return async (_url, { headers }) => {
    assert.equal(headers.Range, 'bytes=0-0');
    return new Response('x', { status: 206, headers: { 'content-range': `bytes 0-0/${size}` } });
  };
}

test('validates explicit private backup settings', () => {
  assert.equal(readOssSettings({}), null);
  assert.throws(() => readOssSettings({ RELEASE_OSS_ENABLED: 'true' }), /缺少配置/);
  const env = {
    RELEASE_OSS_ENABLED: 'true',
    RELEASE_OSS_BUCKET: 'example-mobile',
    RELEASE_OSS_REGION: 'oss-cn-zhangjiakou',
    RELEASE_OSS_PREFIX: 'private/mobile/',
    OSS_ACCESS_KEY_ID: 'fixture',
    OSS_ACCESS_KEY_SECRET: 'fixture',
  };
  assert.equal(readOssSettings(env).region, 'cn-zhangjiakou');
  assert.equal(readOssSettings(env).prefix, 'private/mobile');
  assert.throws(() => readOssSettings({ ...env, RELEASE_OSS_PREFIX: '../' }), /前缀无效/);
  assert.throws(() => readOssSettings({ ...env, RELEASE_OSS_ENDPOINT: 'http://example.invalid' }), /HTTPS/);
});

test('stores a signed APK privately and reuses a verified copy after an overwrite conflict', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mobile-oss-test-'));
  try {
    const artifactName = 'app.apk';
    const sha256 = 'a'.repeat(64);
    writeFileSync(path.join(dir, artifactName), 'bytes');
    const opts = {
      settings: { bucket: 'example-mobile', region: 'cn-zhangjiakou', prefix: 'private/mobile' },
      platform: 'android', entries: [{ artifactName, sha256 }], dir,
    };
    const key = 'private/mobile/appupdate/app.apk';
    const url = 'https://example.invalid/short-lived-url';
    const client = {
      async put(name, file, options) {
        assert.equal(name, key);
        assert.equal(file, path.join(dir, 'app.apk'));
        assert.equal(options.headers['x-oss-object-acl'], 'private');
        assert.equal(options.headers['x-oss-forbid-overwrite'], 'true');
        assert.equal(options.meta.sha256, sha256);
        throw Object.assign(new Error(), { code: 'FileAlreadyExists', status: 409 });
      },
      async head(name) {
        assert.equal(name, key);
        return { meta: { sha256 }, res: { headers: { 'content-length': '5' } } };
      },
      async signatureUrlV4(method, seconds, _, name) {
        assert.deepEqual([method, seconds, name], ['GET', 604_800, key]);
        return url;
      },
    };
    const manifest = await backupToOss({ ...opts, client, fetchImpl: downloadProbe(5) });
    assert.deepEqual(manifest.files.map((file) => [file.key, file.url]), [[key, url]]);
    await assert.rejects(
      backupToOss({ ...opts, client: { ...client, head: async () => ({ meta: {} }) } }),
      /不一致/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uploads large artifacts in private parts and verifies the completed object', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mobile-oss-multipart-'));
  try {
    const artifactName = 'large.apk';
    const filePath = path.join(dir, artifactName);
    const sha256 = 'b'.repeat(64);
    const size = 64 * 1024 * 1024;
    writeFileSync(filePath, '');
    truncateSync(filePath, size);
    const options = {
      settings: { bucket: 'example-mobile', region: 'cn-zhangjiakou', prefix: 'private/mobile' },
      dir, platform: 'android',
      entries: [{ artifactName, sha256 }],
    };
    let aborted;
    const client = {
      async multipartUpload(_key, file, settings) {
        assert.equal(file, filePath);
        assert.equal(settings.partSize, 8 * 1024 * 1024);
        assert.equal(settings.parallel, 3);
        assert.deepEqual(settings.headers, { 'x-oss-object-acl': 'private', 'x-oss-forbid-overwrite': 'true' });
        assert.equal(settings.meta.sha256, sha256);
      },
      async head() { return { meta: { sha256 }, res: { headers: { 'content-length': String(size) } } }; },
      async signatureUrlV4() { return 'https://example.invalid/download'; },
      async abortMultipartUpload(key, uploadId) { aborted = { key, uploadId }; },
    };
    const manifest = await backupToOss({ ...options, client, fetchImpl: downloadProbe(size) });
    assert.equal(manifest.files[0].sizeBytes, size);
    await assert.rejects(backupToOss({
      ...options,
      client: {
        ...client,
        async multipartUpload(_key, _file, settings) {
          settings.progress(0, { uploadId: 'example-upload' });
          throw Object.assign(new Error('internal request details'), { name: 'ConnectionTimeoutError' });
        },
      },
    }), /分片上传失败（ConnectionTimeoutError）/);
    assert.deepEqual(aborted, { key: manifest.files[0].key, uploadId: 'example-upload' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('records a verified OSS backup without an unusable signed download link', async () => {
  const sha256 = 'a'.repeat(64);
  const file = await describeOssObject({
    client: {
      async head() { return { meta: { sha256 }, res: { headers: { 'content-length': '5' } } }; },
      async signatureUrlV4() { return 'https://example.invalid/download'; },
    },
    key: 'private/app.apk',
    artifactName: 'app.apk',
    sha256,
    size: 5,
    fetchImpl: async () => new Response('<Error><Code>ApkDownloadForbidden</Code></Error>', { status: 400 }),
  });
  assert.deepEqual(file, {
    fileName: 'app.apk', key: 'private/app.apk', sha256, sizeBytes: 5, downloadError: 'ApkDownloadForbidden',
  });
});

test('supports public-read object ACL with permanent custom-domain download URL', async () => {
  const settings = readOssSettings({
    RELEASE_OSS_ENABLED: 'true',
    RELEASE_OSS_BUCKET: 'huixi-dowload',
    RELEASE_OSS_REGION: 'cn-beijing',
    RELEASE_OSS_PREFIX: 'mobile/',
    RELEASE_OSS_ENDPOINT: 'https://cdnhx.ottermind.cn/',
    RELEASE_OSS_OBJECT_ACL: 'public-read',
    OSS_ACCESS_KEY_ID: 'fixture',
    OSS_ACCESS_KEY_SECRET: 'fixture',
  });
  assert.equal(settings.objectAcl, 'public-read');
  assert.equal(settings.endpoint, 'https://cdnhx.ottermind.cn');
  assert.throws(() => readOssSettings({
    RELEASE_OSS_ENABLED: 'true',
    RELEASE_OSS_BUCKET: 'huixi-dowload',
    RELEASE_OSS_REGION: 'cn-beijing',
    RELEASE_OSS_PREFIX: 'mobile',
    RELEASE_OSS_OBJECT_ACL: 'public-read-write',
    OSS_ACCESS_KEY_ID: 'fixture',
    OSS_ACCESS_KEY_SECRET: 'fixture',
  }), /ACL/);

  const dir = mkdtempSync(path.join(tmpdir(), 'mobile-oss-public-'));
  try {
    const artifactName = 'huixin_Android_global_1.2.0-20_prod.apk';
    const sha256 = 'c'.repeat(64);
    writeFileSync(path.join(dir, artifactName), 'hello');
    let aclFixed = false;
    let probeCount = 0;
    const client = {
      async put(key, _file, options) {
        assert.equal(key, `mobile/appupdate/${artifactName}`);
        assert.equal(options.headers['x-oss-object-acl'], 'public-read');
        assert.equal(options.headers['Cache-Control'], 'public, max-age=31536000, immutable');
        assert.equal(options.headers['Content-Type'], 'application/vnd.android.package-archive');
      },
      async head() { return { meta: { sha256 }, res: { headers: { 'content-length': '5' } } }; },
      async putACL(key, acl) {
        assert.equal(key, `mobile/appupdate/${artifactName}`);
        assert.equal(acl, 'public-read');
        aclFixed = true;
      },
    };
    const manifest = await backupToOss({
      settings,
      platform: 'android',
      entries: [{ artifactName, sha256 }],
      dir,
      client,
      fetchImpl: async (url) => {
        assert.equal(url, `https://cdnhx.ottermind.cn/mobile/appupdate/${artifactName}`);
        probeCount += 1;
        if (probeCount === 1) return new Response('forbidden', { status: 403 });
        return new Response('h', { status: 206, headers: { 'content-range': 'bytes 0-0/5' } });
      },
    });
    assert.equal(aclFixed, true);
    assert.deepEqual(manifest.files[0], {
      fileName: artifactName,
      key: `mobile/appupdate/${artifactName}`,
      sha256,
      sizeBytes: 5,
      acl: 'public-read',
      url: `https://cdnhx.ottermind.cn/mobile/appupdate/${artifactName}`,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('derives latest APK pointer name only for production Android APK artifacts', () => {
  assert.equal(
    resolveLatestArtifactName({
      artifactName: 'huixin_Android_global_1.1.10-20_prod.apk',
      platform: 'android',
      releaseEnv: 'production',
    }),
    'huixin_Android_global_latest.apk',
  );
  assert.equal(
    resolveLatestArtifactName({
      artifactName: 'huixin_Android_1.1.10-20_prod.apk',
      platform: 'android',
      releaseEnv: 'production',
    }),
    'huixin_Android_latest.apk',
  );
  assert.equal(
    resolveLatestArtifactName({
      artifactName: 'huixin_Android_global_1.1.10-20_test.apk',
      platform: 'android',
      releaseEnv: 'test',
    }),
    null,
  );
  assert.equal(
    resolveLatestArtifactName({
      artifactName: 'huixin_iOS_1.1.10-20_prod.ipa',
      platform: 'ios',
      releaseEnv: 'production',
    }),
    null,
  );
});

test('updates overwritable latest APK pointer on production Android builds and skips it on test builds', async () => {
  const settings = readOssSettings({
    RELEASE_OSS_ENABLED: 'true',
    RELEASE_OSS_BUCKET: 'huixi-dowload',
    RELEASE_OSS_REGION: 'cn-beijing',
    RELEASE_OSS_PREFIX: 'mobile/',
    RELEASE_OSS_ENDPOINT: 'https://cdnhx.ottermind.cn/',
    RELEASE_OSS_OBJECT_ACL: 'public-read',
    OSS_ACCESS_KEY_ID: 'fixture',
    OSS_ACCESS_KEY_SECRET: 'fixture',
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'mobile-oss-latest-'));
  try {
    const prodName = 'huixin_Android_global_1.1.10-20_prod.apk';
    const testName = 'huixin_Android_global_1.1.10-21_test.apk';
    const sha256 = 'd'.repeat(64);
    writeFileSync(path.join(dir, prodName), 'hello');
    writeFileSync(path.join(dir, testName), 'hello');

    const puts = [];
    const heads = [];
    const probed = [];
    const client = {
      async put(key, _file, options) {
        puts.push({ key, headers: options.headers, meta: options.meta });
      },
      async head(key) {
        heads.push(key);
        return { meta: { sha256 }, res: { headers: { 'content-length': '5' } } };
      },
    };
    const fetchImpl = async (url) => {
      probed.push(url);
      return new Response('h', { status: 206, headers: { 'content-range': 'bytes 0-0/5' } });
    };

    const prodManifest = await backupToOss({
      settings,
      platform: 'android',
      releaseEnv: 'production',
      entries: [{ artifactName: prodName, sha256 }],
      dir,
      client,
      fetchImpl,
    });

    assert.equal(puts.length, 2);
    assert.equal(puts[0].key, `mobile/appupdate/${prodName}`);
    assert.equal(puts[0].headers['x-oss-forbid-overwrite'], 'true');
    assert.equal(puts[0].headers['Cache-Control'], 'public, max-age=31536000, immutable');

    assert.equal(puts[1].key, 'mobile/appupdate/huixin_Android_global_latest.apk');
    assert.equal(puts[1].headers['x-oss-forbid-overwrite'], undefined);
    assert.equal(puts[1].headers['x-oss-object-acl'], 'public-read');
    assert.equal(puts[1].headers['Cache-Control'], 'public, max-age=300, must-revalidate');
    assert.equal(puts[1].headers['Content-Type'], 'application/vnd.android.package-archive');
    assert.equal(puts[1].meta.sha256, sha256);

    assert.deepEqual(heads, [
      `mobile/appupdate/${prodName}`,
      'mobile/appupdate/huixin_Android_global_latest.apk',
    ]);
    assert.deepEqual(probed, [
      `https://cdnhx.ottermind.cn/mobile/appupdate/${prodName}`,
      'https://cdnhx.ottermind.cn/mobile/appupdate/huixin_Android_global_latest.apk',
    ]);
    assert.deepEqual(prodManifest.files[0].latest, {
      fileName: 'huixin_Android_global_latest.apk',
      key: 'mobile/appupdate/huixin_Android_global_latest.apk',
      sha256,
      sizeBytes: 5,
      acl: 'public-read',
      url: 'https://cdnhx.ottermind.cn/mobile/appupdate/huixin_Android_global_latest.apk',
    });

    // test 环境绝不覆盖 latest 指针
    puts.length = 0;
    const testManifest = await backupToOss({
      settings,
      platform: 'android',
      releaseEnv: 'test',
      entries: [{ artifactName: testName, sha256 }],
      dir,
      client,
      fetchImpl,
    });
    assert.equal(puts.length, 1);
    assert.equal(puts[0].key, `mobile/appupdate/${testName}`);
    assert.equal(testManifest.files[0].latest, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
