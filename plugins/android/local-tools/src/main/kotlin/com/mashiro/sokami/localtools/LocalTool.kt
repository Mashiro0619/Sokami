package com.mashiro.sokami.localtools

import com.mashiro.sokami.core.CapabilityId
import com.mashiro.sokami.core.FileOpBatch
import com.mashiro.sokami.core.RiskLevel
import com.mashiro.sokami.core.SecretRedactor
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonObject

data class ToolApprovalHint(
    val summary: String,
    val riskLevel: RiskLevel,
    val reason: String,
    val dangerousReason: String? = null,
    val paths: List<String> = emptyList(),
    val domain: String? = null,
    val mcpServer: String? = null,
    val readOnly: Boolean = false,
    /** True for sensitive read-only tools (`web_fetch`, `clipboard_read`, `notifications_list`, `screen_read_nodes`). */
    val requiresExplicitApproval: Boolean = false,
)

data class ToolExecutionContext(
    val sessionId: String,
    val turnId: String,
    val recordFileBatch: suspend (FileOpBatch) -> Unit,
)

data class ToolImagePayload(
    val mimeType: String,
    val base64Data: String,
    val originalWidth: Int,
    val originalHeight: Int,
    val scaledWidth: Int,
    val scaledHeight: Int,
)

data class ToolExecutionResult(
    val text: String,
    val isError: Boolean = false,
    val truncated: Boolean = false,
    /** When non-null, output text MUST be encrypted via Keystore before persisting into SQLite. */
    val sensitivePlaceholderLabel: String? = null,
    val fileBatch: FileOpBatch? = null,
    /** In-memory visual outputs (never written raw to SQLite; hydrated via bounded session frame cache). */
    val images: List<ToolImagePayload> = emptyList(),
)

interface LocalTool {
    val name: String
    val description: String
    val parametersSchema: JsonObject
    val requiredCapability: CapabilityId? get() = null
    val isReadOnly: Boolean get() = false

    fun describeApproval(arguments: JsonObject): ToolApprovalHint
    suspend fun execute(arguments: JsonObject, ctx: ToolExecutionContext): ToolExecutionResult
}

/**
 * Dynamic tool registry whose visible catalog tracks live Android runtime/system permissions.
 * When a permission is revoked in System Settings, the tool immediately disappears from the
 * next model request AND any in-flight execution fails with an explicit permission error.
 */
class LocalToolRegistry(
    private val tools: List<LocalTool>,
    private val isCapabilityGranted: (CapabilityId) -> Boolean,
) {
    fun availableTools(): List<LocalTool> = tools.filter { tool ->
        val cap = tool.requiredCapability
        cap == null || isCapabilityGranted(cap)
    }

    fun find(name: String): LocalTool? = tools.firstOrNull { it.name == name }

    suspend fun executeGuarded(
        name: String,
        arguments: JsonObject,
        ctx: ToolExecutionContext,
    ): ToolExecutionResult {
        val tool = find(name)
            ?: return ToolExecutionResult(text = "Unknown tool: $name", isError = true)
        val cap = tool.requiredCapability
        if (cap != null && !isCapabilityGranted(cap)) {
            return ToolExecutionResult(
                text = "Permission revoked or not granted for capability '${cap.name}'. " +
                    "Enable it in Settings -> Device Capabilities and retry.",
                isError = true,
            )
        }
        return try {
            tool.execute(arguments, ctx)
        } catch (ce: CancellationException) {
            throw ce
        } catch (se: SecurityException) {
            ToolExecutionResult(
                text = "System permission denied while executing '$name': ${SecretRedactor.redact(se.message ?: "SecurityException")}",
                isError = true,
            )
        } catch (e: Exception) {
            ToolExecutionResult(
                text = "Tool '$name' failed: ${SecretRedactor.redact(e.message ?: e.javaClass.simpleName)}",
                isError = true,
            )
        }
    }
}
