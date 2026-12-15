package com.mashiro.sokami.localagent

/**
 * Bounded per-session in-memory cache of visual tool outputs (screenshots / VirtualDisplay frames).
 *
 * Raw base64 images are NEVER written into SQLite so sensitive screenshot payloads respect both
 * the Keystore encryption boundary and mobile memory limits (retaining at most [maxFramesPerSession]
 * most recent frames per session, and releasing immediately on session stop/archive/delete/compact).
 */
internal class SessionToolFrameCache(
    private val maxFramesPerSession: Int = MAX_FRAMES_PER_SESSION,
) {
    private val lock = Any()
    private val sessions = HashMap<String, LinkedHashMap<String, List<ToolResultImage>>>()

    fun put(sessionId: String, itemId: String, images: List<ToolResultImage>) {
        if (images.isEmpty() || maxFramesPerSession <= 0) return
        val bounded = if (images.size > maxFramesPerSession) {
            images.takeLast(maxFramesPerSession)
        } else {
            images.toList()
        }
        synchronized(lock) {
            val map = sessions.getOrPut(sessionId) { LinkedHashMap() }
            map.remove(itemId)
            map[itemId] = bounded
            evictToLimitLocked(map)
        }
    }

    fun get(sessionId: String, itemId: String): List<ToolResultImage> = synchronized(lock) {
        sessions[sessionId]?.get(itemId).orEmpty()
    }

    fun removeItem(sessionId: String, itemId: String) {
        synchronized(lock) {
            val map = sessions[sessionId] ?: return
            map.remove(itemId)
            if (map.isEmpty()) {
                sessions.remove(sessionId)
            }
        }
    }

    fun clearSession(sessionId: String) {
        synchronized(lock) {
            sessions.remove(sessionId)
        }
    }

    fun clearAll() {
        synchronized(lock) {
            sessions.clear()
        }
    }

    fun sessionFrameCount(sessionId: String): Int = synchronized(lock) {
        sessions[sessionId]?.values?.sumOf { it.size } ?: 0
    }

    fun cachedItemIds(sessionId: String): List<String> = synchronized(lock) {
        sessions[sessionId]?.keys?.toList().orEmpty()
    }

    private fun evictToLimitLocked(map: LinkedHashMap<String, List<ToolResultImage>>) {
        var total = map.values.sumOf { it.size }
        val iter = map.entries.iterator()
        while (total > maxFramesPerSession && iter.hasNext()) {
            val oldest = iter.next()
            total -= oldest.value.size
            iter.remove()
        }
    }

    companion object {
        const val MAX_FRAMES_PER_SESSION = 3
    }
}
