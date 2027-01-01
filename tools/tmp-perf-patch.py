#!/usr/bin/env python3
from pathlib import Path

p = Path('android/app/src/main/java/com/wempkg/app/ui/OutputsScreen.kt')
s = p.read_text()
old = '                        items(rows) { (node, depth) ->\n'
new = '                        items(rows, key = { it.first.path }) { (node, depth) ->\n'
assert old in s
s = s.replace(old, new, 1)
p.write_text(s)

p = Path('android/app/src/main/java/com/wempkg/app/ui/ImageCacheStats.kt')
s = p.read_text()
old = 'import java.util.concurrent.atomic.AtomicInteger\n'
new = 'import java.util.concurrent.atomic.LongAdder\n'
assert old in s
s = s.replace(old, new, 1)
old = ''' * 通过 Coil 的 EventListener 统计请求数、内存/网络命中与失败取消数。
 * 热路径只有几个原子自增，常驻开销可以忽略；采样窗口之外也能看到累计值。
'''
new = ''' * 通过 Coil 的 EventListener 统计请求数、内存/网络命中与失败取消数。
 * 热路径只有一次 LongAdder 自增，比 AtomicInteger 的 CAS 自旋在高并发下更省；计数是统计口径，不参与业务判断。
'''
assert old in s
s = s.replace(old, new, 1)
old = '''    private val requests = AtomicInteger()
    private val memoryHits = AtomicInteger()
    private val diskHits = AtomicInteger()
    private val networkHits = AtomicInteger()
    private val otherHits = AtomicInteger()
    private val errors = AtomicInteger()
    private val canceled = AtomicInteger()
'''
new = '''    private val requests = LongAdder()
    private val memoryHits = LongAdder()
    private val diskHits = LongAdder()
    private val networkHits = LongAdder()
    private val otherHits = LongAdder()
    private val errors = LongAdder()
    private val canceled = LongAdder()
'''
assert old in s
s = s.replace(old, new, 1)
for name in ['requests', 'memoryHits', 'diskHits', 'networkHits', 'otherHits', 'errors', 'canceled']:
    s = s.replace(f'{name}.incrementAndGet()', f'{name}.increment()')
old = '''    fun snapshot(): Snapshot {
        val req = requests.get()
        val mem = memoryHits.get()
        val disk = diskHits.get()
        val net = networkHits.get()
        val other = otherHits.get()
        val ok = mem + disk + net + other
        return Snapshot(
            requests = req,
            memoryHits = mem,
            diskHits = disk,
            networkHits = net,
            otherHits = other,
            errors = errors.get(),
            canceled = canceled.get(),
            hitRate = if (ok > 0) (mem + disk).toDouble() / ok else 0.0,
        )
    }
'''
new = '''    fun snapshot(): Snapshot {
        val req = requests.sum().toInt()
        val mem = memoryHits.sum().toInt()
        val disk = diskHits.sum().toInt()
        val net = networkHits.sum().toInt()
        val other = otherHits.sum().toInt()
        val ok = mem + disk + net + other
        return Snapshot(
            requests = req,
            memoryHits = mem,
            diskHits = disk,
            networkHits = net,
            otherHits = other,
            errors = errors.sum().toInt(),
            canceled = canceled.sum().toInt(),
            hitRate = if (ok > 0) (mem + disk).toDouble() / ok else 0.0,
        )
    }
'''
assert old in s
s = s.replace(old, new, 1)
assert 'AtomicInteger(' not in s
p.write_text(s)
print('perf patched')
