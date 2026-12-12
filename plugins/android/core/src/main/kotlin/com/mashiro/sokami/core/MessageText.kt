package com.mashiro.sokami.core

import kotlinx.collections.immutable.PersistentList
import kotlinx.collections.immutable.persistentListOf

/** Fixed-size UTF-16 chunks, plus a short tail. Only consumers that need a String materialize the whole block. */
class MessageText private constructor(
    private val parts: PersistentList<String>,
    private val tail: String,
    val hasText: Boolean,
    private val stream: Any,
    private val hash: Int,
) {
    val length: Int get() = parts.size * SIZE + tail.length

    /** Shared complete chunks and a matching partial tail distinguish appends from branched buffers. */
    fun continues(previous: MessageText): Boolean {
        if (stream !== previous.stream || length < previous.length) return false
        val index = previous.parts.lastIndex
        if (index >= 0 && parts[index] !== previous.parts[index]) return false
        return (parts.getOrNull(index + 1) ?: tail).startsWith(previous.tail)
    }

    fun append(delta: String): MessageText {
        if (delta.isEmpty()) return this
        val visible = hasText || delta.isNotBlank()
        var nextHash = hash
        for (c in delta) nextHash = nextHash * 31 + c.code
        if (tail.length + delta.length < SIZE) {
            return MessageText(parts, tail + delta, visible, stream, nextHash)
        }
        val updated = parts.builder()
        var offset = SIZE - tail.length
        updated.add(tail + delta.substring(0, offset))
        while (offset + SIZE <= delta.length) {
            updated.add(delta.substring(offset, offset + SIZE))
            offset += SIZE
        }
        return MessageText(updated.build(), delta.substring(offset), visible, stream, nextHash)
    }

    fun from(offset: Int): String {
        require(offset in 0..length)
        if (offset >= parts.size * SIZE) return tail.substring(offset - parts.size * SIZE)
        return buildString(length - offset) {
            for (i in offset / SIZE until parts.size) {
                append(parts[i], (offset - i * SIZE).coerceAtLeast(0), SIZE)
            }
            append(tail)
        }
    }

    override fun toString(): String = from(0)
    override fun equals(other: Any?): Boolean = this === other ||
        (other is MessageText && length == other.length && hash == other.hash && tail == other.tail && parts == other.parts)
    override fun hashCode(): Int = hash

    companion object {
        private const val SIZE = 2048
        fun of(text: String): MessageText = if (text.length < SIZE) {
            MessageText(persistentListOf(), text, text.isNotBlank(), Any(), text.hashCode())
        } else {
            MessageText(persistentListOf(), "", false, Any(), 0).append(text)
        }
    }
}
