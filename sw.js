// 应用壳离线缓存：首页网络优先并带超时回退，其余同源资源缓存优先、后台更新
var CACHE = 'yuc-ln-shell-v100';
// 索引包（pyf/rpy/au）故意不进预缓存：它们是按需加载的，进 SHELL 会让首次安装多下 152KB。
// 字体（fonts/files/*.woff2，约 4.5MB 子集）同理不进预缓存：首装体积不翻倍，
// 改走运行时 SWR（cache-first + 后台更新），见 fetch 事件里的字体分支。
// opencc 是搜索归一化的依赖，页面一打开就请求，所以放进预缓存保证离线时搜索仍然可用。
var SHELL = ['./', './index.html', './manifest.webmanifest', './icon.svg', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png', './vendor/opencc-t2cn.js', './data/light-novels-lite.js', './data/light-novels-extra.js', './data/light-novels-ch.js'];
var IMG_LIMIT = 400;

// 判断「这条缓存是不是封面」**只有这一条正则**。
//
// 这里原本还写着 `req.destination === 'image' || ...`，但前半个条件在这条路径上
// 恒为假：cache.keys() 返回的不是当初存进去的那个 Request，而是从缓存条目重建的，
// 只保留 url / method / headers / mode —— destination 一律是空串。
// 实测（scripts/probe-cache-dest.mjs）：同源脚本、bgmimg 封面、ranobedb 封面
// 三类读回来全是 "destination": ""，命中情况 0 / 1 / 1，全部只靠正则。
// 所以那个条件是装饰品，删掉不影响行为，但留着会误导：「destination 能兜底」
// 这个印象一旦成立，将来新增图源时就不会去改正则，那些封面永远进不了回收范围，
// 缓存一路涨到配额满，而表面上看不出来。
// 注意区分：下面 fetch 事件里的 `req.destination === 'image'` 拿到的是原始请求，
// 那个是真的有效，和这里不是一回事。
// 判据是 URL 主机名，改图源必须改这里（index.html 的 IMG_CACHE_RE 要一起改，
// 那个管的是设置面板里「封面 N 张」的计数）。
var IMG_RE = /bgmimg|anibt|ranobedb/;

// 封面缓存有上限：超出后按插入顺序清理最旧的，避免长期使用占满配额
function trimImageCache(cache) {
  return cache.keys().then(function (keys) {
    var imgs = keys.filter(function (req) {
      return IMG_RE.test(req.url);
    });
    if (imgs.length <= IMG_LIMIT) return null;
    var drop = imgs.slice(0, imgs.length - IMG_LIMIT);
    return Promise.all(drop.map(function (req) { return cache.delete(req); }));
  }).catch(function () {});
}

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (cache) {
      // 逐条抓取并缓存，而不是 cache.addAll（全成或全败）：SHELL 里任意一个资源
      // 404/5xx（或配额不足）都会让整个 install reject，skipWaiting 不执行 ——
      // 新版本永远停在 waiting，旧 SW 继续服务，修复永远送不到离线用户。
      // 只有壳本体（./index.html）失败才算安装失败；缺图标之类降级为告警。
      // 必需项：壳本体 + 数据包 + 搜索依赖（opencc）。图标/清单缺了只是降级，
      // 但数据包缺了离线首开就是空列表，而那正是「离线可打开」的核心承诺；
      // 同时 activate 会删掉旧前缀缓存，降级保存等于把旧完整缓存也一并清掉。
      var isRequired = function (url) {
        return url === "./index.html" || url.indexOf("./data/") === 0 || url.indexOf("./vendor/") === 0;
      };
      return Promise.all(SHELL.map(function (url) {
        var req = new Request(url, { cache: 'reload' });
        return fetch(req).then(function (res) {
          if (!res.ok) throw new Error(String(res.status));
          return cache.put(req, res);
        }).catch(function (err) {
          console.warn('[sw] 预缓存失败 ' + url + '：' + (err && err.message));
          if (isRequired(url)) throw err;
        });
      }));
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      // 同源可能还部署着番剧等项目，只清理本项目前缀的旧缓存
      return Promise.all(keys.map(function (key) {
        if (key === CACHE) return null;
        if (key.indexOf('yuc-ln-') !== 0) return null;
        return caches.delete(key);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;

  // 非封面图（SHELL 预缓存的图标、页面截图等）：不写新条目（回收只认封面），
  // 但必须走缓存兜底 —— 直接 return 会让预缓存的图标离线时永远命中不到。
  if (req.destination === 'image' && !IMG_RE.test(req.url)) {
    e.respondWith(caches.match(req).then(function (hit) { return hit || fetch(req); }));
    return;
  }
  // 封面：缓存优先，命中直接返回，未命中走网络并写入缓存。
  // 只缓存 IMG_RE 命中的封面主机：回收（trimImageCache）只统计这些键。
  if (req.destination === 'image') {
    e.respondWith(
      caches.match(req).then(function (hit) {
        if (hit) return hit;
        return fetch(req).then(function (res) {
          // 封面多为跨域 opaque 响应（status 0），同样可以缓存供离线使用
          if (res.ok || res.type === 'opaque') {
            var copy = res.clone();
            caches.open(CACHE).then(function (cache) {
              return cache.put(req, copy).then(function () { return trimImageCache(cache); });
            });
          }
          return res;
        });
      })
    );
    return;
  }

  var url = new URL(req.url);

  if (url.origin !== self.location.origin) return;

  // 字体（fonts/files/*.woff2）：按需 SWR —— 命中先回缓存（渲染不等网络），
  // 后台拉新版本写入缓存供下次使用；未命中走网络并写入。与封面一样不进
  // 预缓存（见文件头注释），写法参照下方数据与静态资源分支。
  if (/\.woff2$/.test(url.pathname) && url.pathname.indexOf('/fonts/') === 0) {
    var fontNet = fetch(req).then(function (res) {
      if (res.ok) {
        var copy = res.clone();
        caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
      }
      return res;
    }).catch(function () { return null; });
    e.waitUntil(fontNet);
    e.respondWith(
      caches.match(req).then(function (hit) { return hit || fontNet; })
    );
    return;
  }

  // 页面本身：网络优先；1.5s 内没回来就先展示缓存，等下次启动再用新版
  if (req.mode === 'navigate') {
    e.respondWith(
      caches.match(req).then(function (hit) {
        var net = fetch(req).then(function (res) {
          if (res.ok) {
            var copy = res.clone();
            caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
            return res;
          }
          // 5xx/4xx 不能原样返回：有缓存壳时用户宁可看旧版，也不想看到错误页。
          // 旧实现只对 fetch reject 回退，部署抖动时的 503 会直接顶到用户面前。
          // 无缓存命中（带 query/深链）时也要回退到缓存里的壳，而不是把 5xx 顶给用户
          return hit || caches.match('./index.html').then(function (shell) { return shell || res; });
        }).catch(function () {
          return hit || caches.match('./index.html');
        });
        if (!hit) return net;
        var timer = new Promise(function (resolve) {
          setTimeout(function () { resolve(hit); }, 1500);
        });
        return Promise.race([net, timer]);
      })
    );
    return;
  }

  // 数据与静态资源：立即用缓存，后台拉新版本供下次使用
  e.respondWith(
    caches.match(req).then(function (hit) {
      var net = fetch(req).then(function (res) {
        if (res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
        }
        return res;
      }).catch(function () {
        return hit;
      });
      return hit || net;
    })
  );
});


