package com.mashiro.sokami.localagent

import com.mashiro.sokami.core.PermissionMode
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

internal fun LocalAndroidBackend.handleTodoWrite(args: JsonObject): Pair<String, Boolean> {
    val allowedKeys = setOf("todos", "explanation")
    val extra = args.keys.firstOrNull { it !in allowedKeys }
    if (extra != null) return "Invalid todo_write arguments: unexpected key '$extra'" to false
    val arr = args["todos"] as? JsonArray ?: return "Invalid todo_write arguments: todos must be an array" to false
    if (arr.size > 32) return "Invalid todo_write arguments: at most 32 todo items are allowed" to false
    val explanationEl = args["explanation"]
    if (explanationEl != null) {
        val exp = (explanationEl as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            ?: return "Invalid todo_write arguments: explanation must be a string" to false
        if (exp.length > 400) return "Invalid todo_write arguments: explanation exceeds 400 characters" to false
    }
    val seen = HashSet<String>()
    var pending = 0
    var inProgress = 0
    var completed = 0
    val validItemKeys = setOf("content", "status")
    for ((idx, el) in arr.withIndex()) {
        val row = el as? JsonObject ?: return "Invalid todo_write arguments: todos[$idx] must be an object" to false
        val badKey = row.keys.firstOrNull { it !in validItemKeys }
        if (badKey != null) return "Invalid todo_write arguments: todos[$idx] unexpected key '$badKey'" to false
        val rawContent = (row["content"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            ?: return "Invalid todo_write arguments: todos[$idx].content must be a string" to false
        val content = rawContent.trim().replace(Regex("\\s+"), " ")
        if (content.isEmpty()) return "Invalid todo_write arguments: todos[$idx].content must not be blank" to false
        if (content.length > 240) return "Invalid todo_write arguments: todos[$idx].content exceeds 240 characters" to false
        if (!seen.add(content)) return "Invalid todo_write arguments: duplicate todo content \"$content\"" to false
        when ((row["status"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull) {
            "pending" -> pending += 1
            "in_progress" -> inProgress += 1
            "completed" -> completed += 1
            else -> return "Invalid todo_write arguments: todos[$idx].status must be pending, in_progress, or completed" to false
        }
    }
    if (arr.isEmpty()) return "Todo list cleared." to true
    return "Updated todo list: $pending pending, $inProgress in progress, $completed completed." to true
}

// ---- Transparent Memory CRUD & Prompt / Automation Management ----


internal fun LocalAndroidBackend.buildActiveToolDeclarations(mode: PermissionMode): List<ToolDeclaration> {
    val list = mutableListOf<ToolDeclaration>()
    for (tool in toolRegistry.availableTools()) {
        if (mode == PermissionMode.PLAN && !tool.isReadOnly) continue
        list.add(ToolDeclaration(tool.name, tool.description, tool.parametersSchema))
    }
    list.add(
        ToolDeclaration(
            name = "ask_user",
            description = "Ask the user one or more structured clarification questions with optional predefined choices.",
            parameters = buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put(
                            "questions",
                            buildJsonObject {
                                put("type", "array")
                                put(
                                    "items",
                                    buildJsonObject {
                                        put("type", "object")
                                        put(
                                            "properties",
                                            buildJsonObject {
                                                put("id", buildJsonObject { put("type", "string") })
                                                put("title", buildJsonObject { put("type", "string") })
                                                put("description", buildJsonObject { put("type", "string") })
                                                put("multiple", buildJsonObject { put("type", "boolean") })
                                                put("required", buildJsonObject { put("type", "boolean") })
                                                put("allowCustom", buildJsonObject { put("type", "boolean") })
                                                put(
                                                    "options",
                                                    buildJsonObject {
                                                        put("type", "array")
                                                        put(
                                                            "items",
                                                            buildJsonObject {
                                                                put("type", "object")
                                                                put(
                                                                    "properties",
                                                                    buildJsonObject {
                                                                        put("value", buildJsonObject { put("type", "string") })
                                                                        put("label", buildJsonObject { put("type", "string") })
                                                                        put("description", buildJsonObject { put("type", "string") })
                                                                    },
                                                                )
                                                                put(
                                                                    "required",
                                                                    buildJsonArray {
                                                                        add(JsonPrimitive("value"))
                                                                        add(JsonPrimitive("label"))
                                                                    },
                                                                )
                                                            },
                                                        )
                                                    },
                                                )
                                            },
                                        )
                                        put("required", buildJsonArray { add(JsonPrimitive("title")) })
                                    },
                                )
                            },
                        )
                        put("question", buildJsonObject { put("type", "string") })
                    },
                )
            },
        ),
    )
    list.add(
        ToolDeclaration(
            name = "propose_plan",
            description = "Submit a Markdown plan card for user review before executing changes.",
            parameters = buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("title", buildJsonObject { put("type", "string") })
                        put("markdown", buildJsonObject { put("type", "string") })
                    },
                )
                put("required", buildJsonArray { add(JsonPrimitive("title")); add(JsonPrimitive("markdown")) })
            },
        ),
    )
    list.add(
        ToolDeclaration(
            name = "todo_write",
            description = "Replace the live in-session task checklist (0-32 unique items). Use for 3+ step tasks; pass [] to clear. In Plan mode prefer propose_plan for the final plan.",
            parameters = buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put(
                            "todos",
                            buildJsonObject {
                                put("type", "array")
                                put(
                                    "items",
                                    buildJsonObject {
                                        put("type", "object")
                                        put(
                                            "properties",
                                            buildJsonObject {
                                                put("content", buildJsonObject { put("type", "string") })
                                                put(
                                                    "status",
                                                    buildJsonObject {
                                                        put("type", "string")
                                                        put(
                                                            "enum",
                                                            buildJsonArray {
                                                                add(JsonPrimitive("pending"))
                                                                add(JsonPrimitive("in_progress"))
                                                                add(JsonPrimitive("completed"))
                                                            },
                                                        )
                                                    },
                                                )
                                            },
                                        )
                                        put("required", buildJsonArray { add(JsonPrimitive("content")); add(JsonPrimitive("status")) })
                                        put("additionalProperties", false)
                                    },
                                )
                            },
                        )
                        put("explanation", buildJsonObject { put("type", "string") })
                    },
                )
                put("required", buildJsonArray { add(JsonPrimitive("todos")) })
                put("additionalProperties", false)
            },
        ),
    )
    // Transparent on-device Memory tools
    list.add(
        ToolDeclaration(
            name = "memory_list",
            description = "List all transparent user and project memories saved on this device.",
            parameters = buildJsonObject {
                put("type", "object")
                put("properties", buildJsonObject {})
            },
        ),
    )
    if (mode != PermissionMode.PLAN) {
        list.add(
            ToolDeclaration(
                name = "memory_save",
                description = "Save or update a transparent durable memory (user preference, feedback, project fact, or reference).",
                parameters = buildJsonObject {
                    put("type", "object")
                    put(
                        "properties",
                        buildJsonObject {
                            put("slug", buildJsonObject { put("type", "string") })
                            put("name", buildJsonObject { put("type", "string") })
                            put("description", buildJsonObject { put("type", "string") })
                            put(
                                "type",
                                buildJsonObject {
                                    put("type", "string")
                                    put(
                                        "enum",
                                        buildJsonArray {
                                            add(JsonPrimitive("user"))
                                            add(JsonPrimitive("feedback"))
                                            add(JsonPrimitive("project"))
                                            add(JsonPrimitive("reference"))
                                        },
                                    )
                                },
                            )
                            put("body", buildJsonObject { put("type", "string") })
                            put("pinned", buildJsonObject { put("type", "boolean") })
                        },
                    )
                    put(
                        "required",
                        buildJsonArray {
                            add(JsonPrimitive("name"))
                            add(JsonPrimitive("body"))
                        },
                    )
                },
            ),
        )
        list.add(
            ToolDeclaration(
                name = "memory_delete",
                description = "Delete a transparent memory by its slug.",
                parameters = buildJsonObject {
                    put("type", "object")
                    put(
                        "properties",
                        buildJsonObject {
                            put("slug", buildJsonObject { put("type", "string") })
                        },
                    )
                    put("required", buildJsonArray { add(JsonPrimitive("slug")) })
                },
            ),
        )
    }
    if (mode != PermissionMode.PLAN) {
        for ((alias, binding) in mcpCatalog.tools) {
            val tool = binding.tool
            list.add(
                ToolDeclaration(
                    name = alias,
                    description = "[MCP: ${binding.endpoint.server.name}] ${tool.description}",
                    parameters = tool.inputSchema,
                ),
            )
        }
    }
    return list
}

internal fun LocalAndroidBackend.isUntrustedOutputTool(toolName: String): Boolean =
    toolName in LocalAndroidBackend.UNTRUSTED_OUTPUT_TOOLS || toolName.startsWith("mcp__")

