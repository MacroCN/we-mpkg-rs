/**
 * 本项目在 JS 里给 Error 挂了几个自定义字段（statusCode / code / badChunk ...）。
 * 这些是运行时约定，写在 .d.ts 里让类型检查认识它们，比在每个模块里 cast 一遍干净。
 */
interface Error {
  statusCode?: number;
  code?: string;
  /** chunkfetch/decodepool：这一块 sha1 对不上，是坏块而不是网络错误 */
  badChunk?: boolean;
  /** 分块取数：这个错误已经重试过，不要再退避 */
  noRetry?: boolean;
  /** 解析/格式错误时的补充字段 */
  offset?: number;
  retryable?: boolean;
}

/**
 * WebAssembly 在 Node 里是全局的（nodejs-mobile 的构建也带 wasm），
 * 但 @types/node 不声明它（它归 lib.webworker / lib.dom）。这里补一条，
 * 免得为了一个 typeof 判断把整个 DOM 类型库拉进来。
 */
declare const WebAssembly: any;

/**
 * 解码线程与主线程之间的消息。字段名是当前唯一的约定，
 * 3.2.27 就因为在主线程组装结果时漏了 `kind`，让「VZstd / VZip / 其它」的统计一直显示 0。
 * 写成全局类型，主线程和线程两侧共用一份，改名/漏字段会被 tsc 直接点出来。
 */
type WorkerReply = {
  type: 'ready' | 'done' | 'error';
  id?: number;
  /** 线程自己的 tid，供 CPU 日志把 decode 线程与磁盘池区分开 */
  tid?: number;
  /** 解出来的明文（可转移的 ArrayBuffer 或 Buffer） */
  out?: any;
  /** VZip 里解出来的那层内容（与 out 相同或更内层） */
  plain?: any;
  /** 容器类型：决定主线程的分布统计 */
  kind?: 'vzip' | 'vzstd' | 'zip' | '';
  isVzip?: boolean;
  sha1?: string;
  /** VZip 各路解码次数（线程内累计快照：native Rust addon / wasm / JS） */
  lz?: { native?: number; wasm?: number; js?: number } | null;
  /** VZstd 各路解码次数（线程内累计快照：native Rust addon / zstddec wasm） */
  zs?: { native?: number; wasm?: number } | null;
  /** 分块解密与 sha1 的 native / JS 计数（线程内累计快照） */
  cs?: { dNative?: number; dJs?: number; sNative?: number; sJs?: number } | null;
  /** 密文那块缓冲的副本（线程用完还回来，主线程还收包池） */
  recycle?: any;
  /** 线程里已经写完盘：只回凭据，不带明文 */
  nowrite?: boolean;
  wrote?: number;
  len?: number;
  /** 线程自报的堆占用（MB） */
  wheap?: number;
  /** 线程内各阶段耗时（aes/decode 等） */
  ms?: { [stage: string]: number };
  message?: string;
  badChunk?: boolean;
  /** 是否复用了主线程送进来的输出缓冲（复用则主线程写完要还池） */
  pooled?: boolean;
  /** 解码线程自己那个 isolate 的 GC 计数 */
  wgc?: { scav?: number; step?: number; ms?: number };
  /** 失败来源：net（连接/超时）或 data（长度/hash 不符、容器不认识） */
  phase?: string;
  /** 线程解不了这种容器（不是坏块）：主线程按原路径解 */
  notContainer?: boolean;
  /** 线程取块时带回来的收包耗时与 socket 事实 */
  net?: { ms?: number; socket?: any };
  code?: string;
};

/** 线程自己收包取块的结果（decodepool.fetchChunk 的 resolve 值） */
type FetchResult = {
  /** 线程已经写进文件的字节数 */
  written: number;
  /** 明文长度 */
  len: number;
  kind: string;
  sha1: string;
  /** 线程内各阶段耗时（aes/unzip/sha/total/net） */
  ms: { [stage: string]: number };
  /** 收包阶段的事实：耗时 + socket（直连取证用） */
  net: { ms?: number; socket?: any } | null;
  heapMb: number;
};

/** 主线程拿到的解码结果（decodepool.decodeChunk 的 resolve 值） */
type DecodeResult = {
  out: Buffer | null;
  plain: Buffer | null;
  kind: string;
  isVzip: boolean;
  sha1: string;
  ms: { [stage: string]: number };
  /** 主线程侧的 IPC + 拷贝耗时，用来和线程内 ms 对账 */
  mainMs: number;
  /** 结果用的是主线程借出去的缓冲（零拷贝复用），写盘完成后要还池 */
  pooled?: boolean;
  /** 密文那块的缓冲（线程里的副本），主线程拿到后直接还收包池 */
  recycle?: Buffer | null;
  /** 线程里写完盘时：实际写入字节数（此时 out 为空） */
  written?: number;
  /** 线程里写完盘时：这块明文长度 */
  len?: number;
};

declare namespace NodeJS {
  interface ProcessEnv {
    WE_MPKG_DIAG?: string;
    WE_MPKG_VERBOSE?: string;
    WE_MPKG_IPV6?: string;
    WE_MPKG_PROXY?: string;
  }
}
