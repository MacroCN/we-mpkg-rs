/**
 * 把 Steam / 网络抛出来的技术报错翻成人话。
 * 输入可能是 Error，也可能只是字符串；输出的字符串前面保留 EResult 编号，方便查文档。
 */

const ERESULT_TEXT = {
  2: 'Steam 返回「失败」（EResult 2），稍后重试',
  3: '连不上 Steam 服务器（EResult 3），检查网络或代理后重试',
  5: '账号或密码错误（EResult 5），检查后重试',
  6: '账号已在其他地方登录（EResult 6）',
  7: '账号未登录或登录状态已失效（EResult 7），重新登录',
  8: '请求无效（EResult 8），检查账号是否有权访问该内容',
  9: '文件/内容不存在（EResult 9），条目可能已下架',
  15: '没有访问权限（EResult 15）：这个账号没买 Wallpaper Engine（AppID 431960），或该内容被区域/成人分级限制',
  16: '账号被限制（EResult 16），去 Steam 客服页看限制原因',
  17: '账号被限制（EResult 17），去 Steam 客服页看限制原因',
  20: '需要先登录（EResult 20）',
  21: '登录凭据已过期（EResult 21），重新登录',
  24: '登录凭据已过期（EResult 24），重新登录',
  25: '账号被限制（EResult 25），去 Steam 客服页看限制原因',
  27: '已经登录过（EResult 27）',
  28: '登录被拒绝（EResult 28），检查账号密码',
  29: '登录被拒绝（EResult 29），检查账号密码',
  36: '登录状态已失效（EResult 36），重新登录',
  40: '该内容不在你的账号库里（EResult 40），先确认账号已拥有它',
  50: '账号被封禁（EResult 50），无法下载',
  51: '账号被封禁（EResult 51），无法下载',
  53: '账号被限制（EResult 53），无法下载',
  55: '账号未登录（EResult 55），重新登录',
  63: '需要邮箱验证码（EResult 63），Steam 已向注册邮箱发送验证码',
  65: '登录凭据已过期（EResult 65），重新登录',
  84: '请求太频繁（EResult 84），等几分钟再试',
  85: '需要 Steam Guard 验证码（EResult 85），请按提示完成验证',
  88: 'Steam Guard 验证码错误（EResult 88），重新输入',
  93: '系统时间与 Steam 不同步（EResult 93），校准时间后重试',
  101: 'Steam 要求完成人机验证（EResult 101），请改用扫码登录或稍后重试',
  105: 'Steam 服务暂时不可用（EResult 105），稍后重试',
  108: '登录被拒绝（EResult 108），检查账号密码',
  112: '内容服务器拒绝请求（EResult 112），检查账号是否有权访问该内容',
  118: '需要先同意 Steam 用户协议（EResult 118），在官方客户端登录一次并同意后重试',
  128: '请求太频繁（EResult 128），等几分钟再试',
};

const TEXT_HINTS = [
  [/Access Denied|access denied|EResult 15|eresult.?15/i, ERESULT_TEXT[15]],
  [/InvalidPassword|invalid password|密码错误/i, ERESULT_TEXT[5]],
  [/TwoFactorCodeMismatch|guard code mismatch|验证码错误/i, ERESULT_TEXT[88]],
  [/Not Logged On|not logged on|LoggedInElsewhere|已失效|登录态/i, ERESULT_TEXT[7]],
  [/RateLimit|rate limit|too many|请求太频繁|429/i, ERESULT_TEXT[84]],
  [/NeedCaptcha|captcha.?required|人机验证/i, ERESULT_TEXT[101]],
  [/\b(?:ban|banned)\b|封禁/i, ERESULT_TEXT[50]],
  [/ENOENT|no such file/i, '文件不存在，可能是内容已下架或缓存被清理'],
  // 这句是 Node 的 TLS 建链阶段报错，九成是本地网络（加速器/VPN/MTU）而不是 Steam 挂了。
  // 证书类错误要先排除：那是证书本身的问题，说成「加速器没接管」会把人带偏。
  [/secure TLS connection was established|EPROTO|wrong version number|packet length too long/i,
    'TLS 握手被中断：加速器/VPN 没接管这个域名，或链路 MTU 过大。换个加速节点、重连一次加速器再试（本应用已优先走 IPv4）'],
  [/certificate|CERT_|self[- ]signed|unable to verify|altnames/i,
    'HTTPS 证书校验失败：检查手机时间是否正确、是否被代理/加速器换了证书，或换个网络再试'],
];

function rawText(e) {
  if (!e) return '';
  if (typeof e === 'string') return e;
  return (e && e.message) || String(e);
}

function eresultOf(text) {
  const m = text.match(/E[Rr]esult[^0-9]{0,4}(\d{1,3})/);
  if (m) return Number(m[1]);
  const m2 = text.match(/eresult[^0-9]{0,4}(\d{1,3})/i);
  return m2 ? Number(m2[1]) : null;
}

/** 把 Error/字符串变成一句人话（保留 EResult 编号） */
function humanizeMessage(e) {
  const orig = rawText(e).trim();
  if (!orig) return '未知错误';
  const code = eresultOf(orig);
  if (code && ERESULT_TEXT[code]) return ERESULT_TEXT[code];
  for (const [re, msg] of TEXT_HINTS) {
    if (re.test(orig)) return msg;
  }
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(orig)) {
    return `连不上 Steam 服务器（${orig}）：检查代理/网络，或在设置页点「测试连通性」`;
  }
  if (/timeout|timed out|ETIMEDOUT/i.test(orig)) {
    return `请求超时（${orig}）：网络不稳或 CDN 节点慢，重试或换代理`;
  }
  return orig;
}

/** 同上，但返回 Error，保留 cause 方便日志排查 */
function humanize(e) {
  const message = humanizeMessage(e);
  const err = new Error(message);
  err.cause = e;
  return err;
}

const RULES = [
  {
    category: 'auth', title: 'Steam 登录失效', retryable: true,
    re: /还没有登录|未登录|log ?in|refresh token|not logged|Access Denied|EResult (?:7|15|20|21|24|36|55)\b|\bHTTP\s*40[13]\b|\bUnauthorized\b|\bForbidden\b|登录已/i,
    hint: '重新登录 Steam 后再点「重试」。',
  },
  {
    category: 'storage', title: '存储空间不足', retryable: true,
    re: /ENOSPC|No space left|磁盘空间不足|存储空间不足|空间不足|设备上没有空间/i,
    hint: '清理手机存储或旧成品后重试，也可以在设置里把下载/输出目录换到大容量分区。',
  },
  {
    category: 'memory', title: '内存不足', retryable: true,
    re: /ENOMEM|Out of memory|\bOOM\b|allocation failed|内存不足|Cannot allocate/i,
    hint: '关闭其他应用后重试；大壁纸建议把画质档位调到「均衡」或「流畅」。',
  },
  {
    category: 'container', title: '成品超过 2 GiB 上限', retryable: true,
    re: /2\s*GiB|PKG_TOO_LARGE|容器超过|单条目超过|装不下更大的容器|超过 mpkg 上限/i,
    hint: '把视频画质档位调低（均衡/流畅），或换一条更短的视频后重试。',
  },
  {
    category: 'unsupported', title: '手机端不支持此类型', retryable: false,
    re: /Web 类型|Application 类型|application 类型|没有运行环境|不支持打包|网页类型/i,
    hint: '重新下载时勾选「下载原始资源」，导出原始文件到其他设备使用。',
  },
  {
    category: 'local-import', title: '本机导入转换失败', retryable: true,
    re: /桌面 pkg|本机导入|原格式.*(?:zip|包)|zip 解包/i,
    hint: '展开任务日志查看详细原因；确认 pkg 或原格式 zip 完整后可重试，或重新导入。',
  },
  {
    category: 'transcode', title: '视频/纹理转换失败', retryable: true,
    re: /ffmpeg|转码|MediaCodec|视频.*失败|纹理.*失败|转换.*失败|无法读取视频尺寸|转码超时/i,
    hint: '查看任务日志确认是哪个文件；必要时降低画质档位后重试。',
  },
  {
    category: 'network', title: '网络连接失败', retryable: true,
    re: /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|timeout|timed out|连不上|请求超时|网络|连接失败|超时|CDN|TLS|证书/i,
    hint: '检查网络/代理或切换 CDN 节点后重试。',
  },
  {
    category: 'corrupt', title: '下载内容损坏', retryable: true,
    re: /MP4.*自检|自检未通过|PRECHECK_FAILED|样本表|moov|mdat|容器目录|截断|损坏|校验失败|hash/i,
    hint: '删除缓存后重新下载；如果仍失败，可能是源文件本身不完整。',
  },
  {
    category: 'cancelled', title: '任务已取消', retryable: true,
    re: /取消|cancelled|canceled/i,
    hint: '需要时点「重试」继续。',
  },
];

/**
 * 给任务失败做展示层分类：原始错误文本不变，只补一个可读标题 + 下一步建议。
 * @param {Error|string|null} err
 */
function classifyError(err) {
  const message = rawText(err).trim();
  if (!message) return null;
  const code = String((err && err.code) || '');
  for (const r of RULES) {
    if ((code && r.re.test(code)) || r.re.test(message)) {
      return { category: r.category, title: r.title, hint: r.hint, retryable: r.retryable };
    }
  }
  return {
    category: 'unknown', title: '处理失败',
    hint: '展开任务日志查看详细原因；可清理下载缓存后重试。', retryable: true,
  };
}

module.exports = { humanize, humanizeMessage, eresultOf, classifyError, RULES,
};
