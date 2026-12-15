package com.mashiro.sokami.localtools.adb

import com.mashiro.sokami.localtools.ShellCommandResult
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.IOException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLSocket

class AdbMessage(val command: Int, val arg0: Int, val arg1: Int, val data: ByteArray = EMPTY) {
    fun encode(): ByteArray = ByteBuffer.allocate(HEADER + data.size).order(ByteOrder.LITTLE_ENDIAN).apply {
        putInt(command)
        putInt(arg0)
        putInt(arg1)
        putInt(data.size)
        putInt(data.fold(0) { s, b -> s + (b.toInt() and 0xff) })
        putInt(command.inv())
        put(data)
    }.array()

    companion object {
        const val HEADER = 24
        val EMPTY = ByteArray(0)
        const val CNXN = 0x4e584e43
        const val AUTH = 0x48545541
        const val OPEN = 0x4e45504f
        const val OKAY = 0x59414b4f
        const val CLSE = 0x45534c43
        const val WRTE = 0x45545257
        const val STLS = 0x534c5453
        const val VERSION = 0x01000001
        const val STLS_VERSION = 0x01000000
        const val MAX_PAYLOAD = 1024 * 1024
        const val AUTH_TOKEN = 1
        const val AUTH_SIGNATURE = 2

        fun read(input: DataInputStream, maxData: Int = MAX_PAYLOAD): AdbMessage {
            val h = ByteArray(HEADER)
            input.readFully(h)
            val b = ByteBuffer.wrap(h).order(ByteOrder.LITTLE_ENDIAN)
            val cmd = b.int
            val a0 = b.int
            val a1 = b.int
            val len = b.int
            b.int // checksum
            val magic = b.int
            if (magic != cmd.inv()) throw IOException("Bad ADB message header")
            if (len < 0 || len > maxData) throw IOException("ADB message too large ($len bytes)")
            val data = if (len == 0) EMPTY else ByteArray(len).also { input.readFully(it) }
            return AdbMessage(cmd, a0, a1, data)
        }
    }
}

class AdbClosedException : IOException("ADB connection closed")
class AdbNotPairedException(message: String) : IOException(message)

/**
 * Pure-Kotlin TLS 1.3 ADB wire transport (`CNXN -> STLS -> TLS 1.3 -> CNXN`, `shell,v2,raw:` demuxed streams).
 * Adapted from DSH-Android (Apache-2.0, `AdbConnection.kt`).
 */
class AdbConnection private constructor(private var socket: Socket, private val key: AdbKey) : Closeable {
    private var input = DataInputStream(socket.getInputStream())
    private var output: OutputStream = socket.getOutputStream()
    private val writeLock = Any()
    private val streams = ConcurrentHashMap<Int, LinkedBlockingQueue<AdbMessage>>()
    private val nextId = AtomicInteger(1)
    @Volatile private var closed = false
    @Volatile var onClosed: ((Throwable?) -> Unit)? = null
    var features: Set<String> = emptySet()
        private set
    var maxData = AdbMessage.MAX_PAYLOAD
        private set
    val isOpen: Boolean get() = !closed
    private var tlsStarted = false

    private fun send(m: AdbMessage) = synchronized(writeLock) {
        output.write(m.encode())
        output.flush()
    }

    private fun handshake(timeoutMs: Int) {
        try {
            handshakeSteps(timeoutMs)
        } catch (e: IOException) {
            if (e is AdbNotPairedException || e is SocketTimeoutException || !tlsStarted) throw e
            throw AdbNotPairedException("adbd rejected Sokami's key (not paired or pairing removed): ${e.message ?: e.javaClass.simpleName}")
        }
    }

    private fun handshakeSteps(timeoutMs: Int) {
        socket.soTimeout = timeoutMs
        send(AdbMessage(AdbMessage.CNXN, AdbMessage.VERSION, AdbMessage.MAX_PAYLOAD, "host::features=shell_v2,cmd".toByteArray()))
        var signed = false
        while (true) {
            val m = AdbMessage.read(input)
            when (m.command) {
                AdbMessage.STLS -> {
                    send(AdbMessage(AdbMessage.STLS, AdbMessage.STLS_VERSION, 0))
                    val tls = key.sslContext().socketFactory.createSocket(socket, socket.inetAddress.hostAddress, socket.port, true) as SSLSocket
                    tlsStarted = true
                    tls.startHandshake()
                    socket = tls
                    input = DataInputStream(tls.inputStream.buffered())
                    output = tls.outputStream
                }
                AdbMessage.AUTH -> {
                    if (m.arg0 != AdbMessage.AUTH_TOKEN) continue
                    if (signed) throw AdbNotPairedException("adbd does not trust Sokami's ADB key")
                    send(AdbMessage(AdbMessage.AUTH, AdbMessage.AUTH_SIGNATURE, 0, key.signToken(m.data)))
                    signed = true
                }
                AdbMessage.CNXN -> {
                    maxData = m.arg1.coerceIn(4096, AdbMessage.MAX_PAYLOAD)
                    features = parseFeatures(String(m.data, Charsets.UTF_8))
                    socket.soTimeout = 0
                    return
                }
                else -> Unit
            }
        }
    }

    private fun startReader() = Thread(
        {
            var error: Throwable? = null
            try {
                while (!closed) {
                    val m = AdbMessage.read(input, maxData.coerceAtLeast(AdbMessage.MAX_PAYLOAD))
                    when (m.command) {
                        AdbMessage.OKAY, AdbMessage.WRTE, AdbMessage.CLSE -> {
                            val q = streams[m.arg1]
                            if (q != null) q.put(m)
                            else if (m.command != AdbMessage.CLSE) runCatching { send(AdbMessage(AdbMessage.CLSE, 0, m.arg0)) }
                        }
                        else -> Unit
                    }
                }
            } catch (t: Throwable) {
                error = t
            }
            shutdown(if (closed) null else error)
        },
        "sokami-adb-reader",
    ).apply { isDaemon = true; start() }

    fun exec(command: String, timeoutMs: Long = 15_000L, maxBytes: Int = 2 * 1024 * 1024): ShellCommandResult {
        if (closed) throw AdbClosedException()
        val v2 = SHELL_V2 in features
        val local = nextId.getAndIncrement()
        val queue = LinkedBlockingQueue<AdbMessage>()
        streams[local] = queue
        var remoteId: Int? = null
        var remoteClosed = false
        try {
            if (closed) throw AdbClosedException()
            send(AdbMessage(AdbMessage.OPEN, local, 0, ((if (v2) "shell,v2,raw:" else "shell:") + command + "\u0000").toByteArray()))
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
            fun next(): AdbMessage? {
                val left = deadline - System.nanoTime()
                if (left <= 0) return null
                val m = queue.poll(left, TimeUnit.NANOSECONDS) ?: return null
                if (m === LOST) throw IOException("ADB connection lost")
                return m
            }
            val stdout = ByteArrayOutputStream()
            val stderr = ByteArrayOutputStream()
            fun append(dst: ByteArrayOutputStream, b: ByteArray) {
                if (dst.size() < maxBytes) dst.write(b, 0, minOf(b.size, maxBytes - dst.size()))
            }
            val first = next() ?: return ShellCommandResult(TIMED_OUT, stdout.toByteArray(), stderr.toString(Charsets.UTF_8.name()))
            if (first.command == AdbMessage.CLSE) {
                remoteClosed = true
                throw IOException("adbd refused shell service")
            }
            val remote = first.arg0
            remoteId = remote
            if (v2) send(AdbMessage(AdbMessage.WRTE, local, remote, ShellPacket.encode(ShellPacket.CLOSE_STDIN, AdbMessage.EMPTY)))
            val decoder = ShellPacket.Decoder()
            var exit: Int? = null
            while (true) {
                val m = next() ?: return ShellCommandResult(TIMED_OUT, stdout.toByteArray(), stderr.toString(Charsets.UTF_8.name()))
                when (m.command) {
                    AdbMessage.WRTE -> {
                        send(AdbMessage(AdbMessage.OKAY, local, remote))
                        if (!v2) {
                            append(stdout, m.data)
                        } else {
                            decoder.feed(m.data) { id, data ->
                                when (id) {
                                    ShellPacket.STDOUT -> append(stdout, data)
                                    ShellPacket.STDERR -> append(stderr, data)
                                    ShellPacket.EXIT -> exit = if (data.isNotEmpty()) data[0].toInt() and 0xff else 0
                                }
                            }
                        }
                    }
                    AdbMessage.CLSE -> {
                        remoteClosed = true
                        return ShellCommandResult(
                            exit ?: if (v2) -1 else 0,
                            stdout.toByteArray(),
                            stderr.toString(Charsets.UTF_8.name()),
                        )
                    }
                }
            }
        } finally {
            streams.remove(local)
            val r = remoteId
            if (r != null && !remoteClosed && !closed) {
                runCatching { send(AdbMessage(AdbMessage.CLSE, local, r)) }
            }
        }
    }

    private fun shutdown(error: Throwable?) {
        val first = synchronized(this) { val was = closed; closed = true; !was }
        runCatching { socket.close() }
        streams.values.forEach { it.offer(LOST) }
        if (first) onClosed?.invoke(error)
    }

    override fun close() {
        if (!closed) shutdown(null)
    }

    companion object {
        const val SHELL_V2 = "shell_v2"
        const val TIMED_OUT = 124
        private val LOST = AdbMessage(0, 0, 0)

        fun open(host: String, port: Int, key: AdbKey, timeoutMs: Int = 10_000): AdbConnection {
            val s = Socket()
            try {
                s.tcpNoDelay = true
                s.connect(InetSocketAddress(host, port), timeoutMs)
                return AdbConnection(s, key).apply {
                    handshake(timeoutMs)
                    startReader()
                }
            } catch (e: Throwable) {
                runCatching { s.close() }
                throw e
            }
        }

        fun parseFeatures(banner: String): Set<String> = banner.substringAfter("::", "").split(';')
            .firstOrNull { it.startsWith("features=") }?.removePrefix("features=")?.split(',')
            ?.map { it.trim() }?.filter { it.isNotEmpty() }?.toSet()
            ?: emptySet()
    }
}

object ShellPacket {
    const val STDIN = 0
    const val STDOUT = 1
    const val STDERR = 2
    const val EXIT = 3
    const val CLOSE_STDIN = 4

    fun encode(id: Int, data: ByteArray): ByteArray =
        ByteBuffer.allocate(5 + data.size).order(ByteOrder.LITTLE_ENDIAN).put(id.toByte()).putInt(data.size).put(data).array()

    class Decoder {
        private var buf = ByteArray(0)
        fun feed(chunk: ByteArray, onPacket: (Int, ByteArray) -> Unit) {
            buf += chunk
            var at = 0
            while (buf.size - at >= 5) {
                val len = ByteBuffer.wrap(buf, at + 1, 4).order(ByteOrder.LITTLE_ENDIAN).int
                if (len < 0 || buf.size - at - 5 < len) break
                onPacket(buf[at].toInt() and 0xff, buf.copyOfRange(at + 5, at + 5 + len))
                at += 5 + len
            }
            buf = buf.copyOfRange(at, buf.size)
        }
    }
}
