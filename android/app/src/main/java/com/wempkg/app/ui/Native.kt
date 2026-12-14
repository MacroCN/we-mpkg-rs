package com.wempkg.app.ui

/** Compose 界面需要用到、但只有 Java 外壳才做得到的动作（拉起壁纸引擎、系统文件选择器等） */
interface NativeHost {
    fun openMpkg(path: String): String
    fun openFile(path: String): String
    fun pickFolder()
    fun quitApp()

    /** 当前应连接的服务地址（本地 127.0.0.1 或上次配置的远程地址） */
    fun initialUrl(): String
    fun startLocal()
    fun startRemote(url: String, token: String)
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

    @JvmStatic
    fun install(h: NativeHost?) {
        host = h
    }

    fun get(): NativeHost? = host
}
