package com.wempkg.app.ui

/** Compose 界面需要用到、但只有 Java 外壳才做得到的动作（拉起壁纸引擎、系统文件选择器等） */
interface NativeHost {
    fun openMpkg(path: String): String
    fun openFile(path: String): String
    fun pickFolder()
    fun quitApp()

    /** 系统文件选择器选一个 .mpkg / .pkg / 原格式 .zip，拷到 Node 暂存目录后通过 Native.onMpkgImportResult 回传 */
    fun pickMpkgFile()

    /** 系统目录选择器选一个已解包的场景/视频文件夹，压缩为暂存 zip 后复用 onMpkgImportResult 导入 */
    fun pickImportFolder()

    /** 系统文件选择器选订阅 JSON 备份，拷到 Node 暂存目录后通过 Native.onSubsBackupPick 回传 */
    fun pickSubsBackupFile()

    /** 系统文件选择器选替换条目用的媒体文件，按 entry 回传暂存路径 */
    fun pickReplacementFile(entry: String)

    /** 重新探测/拉起本机 Node（浏览页连接失败重试时用） */
    fun startLocal()

    /** Android 17+ 访问局域网地址需要的 ACCESS_LOCAL_NETWORK 运行时权限 */
    fun hasLocalNetworkPermission(): Boolean
    fun requestLocalNetworkPermission()

    fun allFilesAccess(): Boolean
    fun requestAllFiles()

    /** 诊断模式：开启后记 info 日志、性能采样，并让 Node 侧记录网络耗时 */
    fun diagMode(): Boolean
    fun setDiagMode(on: Boolean): String

    /**
     * 日志采集总开关（正式版可关）。关掉后只记录错误与崩溃，非必要采集不再跑：
     * 不写 info/启动指纹、Node 侧普通输出丢弃、性能采样停掉。
     */
    fun logCapture(): Boolean
    fun setLogCapture(on: Boolean): String

    /** 打包日志并拉起系统分享，返回给界面的一行提示 */
    fun exportDiagnostics(): String
    fun clearLogs(): String

    /** 当前日志占用（人类可读，如 "3.2 MB"），用于让用户知道什么时候该清 */
    fun logStats(): String
}

object Native {
    @Volatile
    private var host: NativeHost? = null

    /** 系统目录选择器回来后的回调（Compose 设置页用它把新目录写回服务） */
    @Volatile
    var onOutputDir: ((String) -> Unit)? = null

    @JvmStatic
    fun notifyOutputDir(path: String) {
        onOutputDir?.invoke(path)
    }

    /** 系统文件选择结果：path=暂存文件绝对路径（取消时为 null），error=失败原因（取消时为 null） */
    @Volatile
    var onMpkgImportResult: ((String?, String?) -> Unit)? = null

    @JvmStatic
    fun notifyMpkgImport(path: String?, error: String?) {
        onMpkgImportResult?.invoke(path, error)
    }

    /** 订阅 JSON 备份选择结果：path=暂存文件绝对路径（取消时为 null），error=失败原因（取消时为 null） */
    @Volatile
    var onSubsBackupPick: ((String?, String?) -> Unit)? = null

    @JvmStatic
    fun notifySubsBackupPick(path: String?, error: String?) {
        onSubsBackupPick?.invoke(path, error)
    }

    /** 替换媒体文件选择结果：entry=目标条目，path=暂存路径（取消/失败为 null），error=失败原因 */
    @Volatile
    var onReplacePickResult: ((String, String?, String?) -> Unit)? = null

    @JvmStatic
    fun notifyReplacePick(entry: String, path: String?, error: String?) {
        onReplacePickResult?.invoke(entry, path, error)
    }

    /** 本地网络权限申请结果回调（附近分享扫码/发送前调用） */
    @Volatile
    var onLocalNetwork: ((Boolean) -> Unit)? = null

    @JvmStatic
    fun notifyLocalNetwork(granted: Boolean) {
        onLocalNetwork?.invoke(granted)
    }

    @JvmStatic
    fun install(h: NativeHost?) {
        host = h
    }

    fun get(): NativeHost? = host
}
