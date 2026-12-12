package com.mashiro.sokami.localagent

import java.io.BufferedReader
import java.io.IOException

data class SseEvent(val event: String?, val data: String)

/** Parses an RFC/WHATWG Server-Sent Events stream line by line with hard size bounds (P1-30). */
object SseParser {
    const val MAX_LINE_CHARS = 512 * 1024
    const val MAX_EVENT_CHARS = 2 * 1024 * 1024

    fun readEvents(
        reader: BufferedReader,
        maxLineChars: Int = MAX_LINE_CHARS,
        maxEventChars: Int = MAX_EVENT_CHARS,
        onEvent: (SseEvent) -> Boolean,
    ) {
        var eventName: String? = null
        val dataLines = StringBuilder()
        val lineBuf = StringBuilder()
        val charBuf = CharArray(8192)
        var bufPos = 0
        var bufLen = 0
        fun readBoundedLine(): String? {
            lineBuf.setLength(0)
            while (true) {
                if (bufPos >= bufLen) {
                    bufLen = reader.read(charBuf, 0, charBuf.size)
                    bufPos = 0
                    if (bufLen <= 0) return if (lineBuf.isEmpty()) null else lineBuf.toString()
                }
                val start = bufPos
                var nlIdx = -1
                var i = start
                while (i < bufLen) {
                    if (charBuf[i] == '\n') {
                        nlIdx = i
                        break
                    }
                    i++
                }
                if (nlIdx >= 0) {
                    val chunkLen = nlIdx - start
                    if (lineBuf.length + chunkLen > maxLineChars) {
                        // Allow trailing `\r` right at the boundary before stripping it.
                        val trailingCr = chunkLen > 0 && charBuf[nlIdx - 1] == '\r'
                        val effectiveLen = if (trailingCr) chunkLen - 1 else chunkLen
                        if (lineBuf.length + effectiveLen > maxLineChars) {
                            throw IOException("SSE line exceeded maximum allowed size ($maxLineChars chars)")
                        }
                        lineBuf.append(charBuf, start, effectiveLen)
                    } else {
                        lineBuf.append(charBuf, start, chunkLen)
                        if (lineBuf.isNotEmpty() && lineBuf[lineBuf.length - 1] == '\r') {
                            lineBuf.setLength(lineBuf.length - 1)
                        }
                    }
                    bufPos = nlIdx + 1
                    return lineBuf.toString()
                } else {
                    val chunkLen = bufLen - start
                    if (lineBuf.length + chunkLen > maxLineChars) {
                        throw IOException("SSE line exceeded maximum allowed size ($maxLineChars chars)")
                    }
                    lineBuf.append(charBuf, start, chunkLen)
                    bufPos = bufLen
                }
            }
        }
        fun dispatch(): Boolean {
            if (dataLines.isEmpty() && eventName == null) return true
            val ev = SseEvent(eventName, dataLines.toString())
            eventName = null
            dataLines.setLength(0)
            return if (ev.data.isEmpty()) true else onEvent(ev)
        }
        while (true) {
            val line = readBoundedLine() ?: break
            when {
                line.isEmpty() -> if (!dispatch()) return
                line.startsWith(':') -> Unit // comment/keep-alive
                line.startsWith("event:") -> eventName = line.substring(6).trim()
                line.startsWith("data:") -> {
                    val payload = line.substring(5).let { if (it.startsWith(' ')) it.substring(1) else it }
                    val extra = payload.length + if (dataLines.isNotEmpty()) 1 else 0
                    if (dataLines.length + extra > maxEventChars) {
                        throw IOException("SSE event exceeded maximum allowed size ($maxEventChars chars)")
                    }
                    if (dataLines.isNotEmpty()) dataLines.append('\n')
                    dataLines.append(payload)
                }
            }
        }
        dispatch()
    }
}
