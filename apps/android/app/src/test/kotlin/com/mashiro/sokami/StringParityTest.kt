package com.mashiro.sokami

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/** Guarantees 100% key and format-specifier parity between English and zh-CN Android string tables. */
class StringParityTest {
    private val placeholderRegex = Regex("""%\d+\$(?:\.\d+)?[sdf]""")

    @Test
    fun englishAndSimplifiedChineseStringsHaveExactParity() {
        // Gradle runs :app tests with working dir at apps/android/app
        val candidates = listOf(
            File("../../../plugins/android/ui/src/main/res"),
            File("../../plugins/android/ui/src/main/res"),
        )
        val resDir = candidates.firstOrNull { it.isDirectory }
            ?: error("Could not locate plugins/android/ui/src/main/res from ${File(".").absolutePath}")

        val en = parseDirectory(File(resDir, "values"))
        val zh = parseDirectory(File(resDir, "values-zh-rCN"))
        assertTrue("Expected at least 100 string entries, found ${en.size}", en.size >= 100)

        val missingInZh = en.keys - zh.keys
        val extraInZh = zh.keys - en.keys
        assertEquals("Missing keys in values-zh-rCN/strings.xml", emptySet<String>(), missingInZh)
        assertEquals("Extra keys in values-zh-rCN/strings.xml", emptySet<String>(), extraInZh)

        for ((key, enVal) in en) {
            val zhVal = zh[key].orEmpty()
            val enPh = placeholderRegex.findAll(enVal).map { it.value }.sorted().toList()
            val zhPh = placeholderRegex.findAll(zhVal).map { it.value }.sorted().toList()
            assertEquals("Format specifier mismatch for string '$key'", enPh, zhPh)
        }
    }

    private fun parseDirectory(dir: File): Map<String, String> = buildMap {
        for (file in dir.listFiles().orEmpty().filter { it.extension == "xml" }) {
            putAll(parseStrings(file))
        }
    }

    private fun parseStrings(file: File): Map<String, String> {
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = doc.getElementsByTagName("string")
        val map = linkedMapOf<String, String>()
        for (i in 0 until nodes.length) {
            val el = nodes.item(i)
            val name = el.attributes.getNamedItem("name").nodeValue
            map[name] = el.textContent
        }
        return map
    }
}
