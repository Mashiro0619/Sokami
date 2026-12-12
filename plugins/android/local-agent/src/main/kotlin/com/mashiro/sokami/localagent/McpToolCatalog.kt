package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.McpServerConfig
import com.mashiro.sokami.core.McpToolSpec
import java.security.MessageDigest
import java.util.UUID

/** An alias is valid only for the endpoint, credentials and catalog used to advertise it. */
internal class McpToolCatalog {
    class Binding(val endpoint: Endpoint, val tool: McpToolSpec)

    class Endpoint(val server: McpServerConfig) {
        val tools: Map<String, Binding> = if (!server.enabled) emptyMap() else buildMap {
            val revision = UUID.randomUUID()
            for (tool in server.discoveredTools) {
                val prefix = "mcp__${safe(server.id, 12)}__${safe(tool.name, 28)}"
                val digest = MessageDigest.getInstance("SHA-256")
                    .digest("$revision\u0000${tool.name}".toByteArray())
                    .take(8).joinToString("") { "%02x".format(it) }
                put("${prefix}_$digest", Binding(this@Endpoint, tool))
            }
        }

        private fun safe(value: String, length: Int): String =
            value.replace(LocalAndroidBackend.MCP_INVALID_CHAR_REGEX, "_").trim('_').take(length)
    }

    private var endpoints = emptyMap<String, Endpoint>()
    @Volatile var tools = emptyMap<String, Binding>()
        private set

    @Synchronized fun endpoint(id: String): Endpoint? = endpoints[id]

    @Synchronized fun replace(servers: List<McpServerConfig>, revokedId: String?) {
        endpoints = servers.associate { server ->
            val previous = endpoints[server.id]
            server.id to (previous?.takeIf { server.id != revokedId && it.server == server } ?: Endpoint(server))
        }
        tools = buildMap { for (endpoint in endpoints.values) putAll(endpoint.tools) }
    }
}

internal fun LocalAndroidBackend.reloadMcpServers(revokedId: String? = null) = synchronized(mcpCatalog) {
    val servers = store.listMcpServers()
    if (revokedId == null && servers == _mcpServers.value) return@synchronized
    val previous = mcpCatalog.tools
    mcpCatalog.replace(servers, revokedId)
    if (revokedId != null) mcpClient?.invalidateSession(revokedId)
    val expired = previous.keys - mcpCatalog.tools.keys
    if (expired.isNotEmpty()) sessionAllowedTools.values.forEach { it.removeAll(expired) }
    _mcpServers.value = servers
}
