# Third-Party Notices

Sokami itself is licensed under the [MIT License](LICENSE). This file documents third-party assets bundled directly in the repository, dual-license selections for runtime dependencies, and Android third-party notices.

For desktop releases, the full machine-generated npm dependency license manifest (`licenses.json`), `LICENSE.electron.txt`, and `LICENSES.chromium.html` are bundled with the application and viewable under **Settings → About → Open-Source Licenses**.

---

## 1. Dual-License Runtime Dependency Elections (Desktop & Web)

- **elkjs** (`EPL-2.0 OR GPL-3.0-or-later`, transitive dependency of `mermaid`): Sokami elects to distribute `elkjs` unmodified under the **Eclipse Public License 2.0 (EPL-2.0)**. Source code is available at <https://github.com/kieler/elkjs>. The full EPL-2.0 license text is included in the desktop release manifest (`licenses.json`).
- **DOMPurify** (`MPL-2.0 OR Apache-2.0`): Sokami elects to distribute `dompurify` under the **Apache License 2.0 (Apache-2.0)**. Source code is available at <https://github.com/cure53/DOMPurify>.

---

## 2. Bundled Fonts (SIL Open Font License 1.1)

The following font files are bundled in `plugins/android/ui/src/main/res/font/` and packaged into Android APK releases under the **SIL Open Font License, Version 1.1 (OFL-1.1)**:

- **Google Sans Flex** (`google_sans_flex.ttf`): Copyright 2015 Google LLC. All Rights Reserved. Modified version (SIL OFL-1.1): unused variation axes pinned to defaults (`wdth=100`, `ROND=0`, `slnt=0`) while retaining full `wght` and `opsz` variable axes and original glyphs.
- **JetBrains Mono** (`jetbrains_mono.ttf`): Copyright 2020 The JetBrains Mono Project Authors (<https://github.com/JetBrains/JetBrainsMono>).

```text
-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

---

## 3. Android Application Third-Party Components

- **Lucide Icons** (embedded vector paths in `SokamiIcons`): ISC License (<https://lucide.dev>).
- **AndroidX & Jetpack Compose** (Core KTX, Activity Compose, Lifecycle, Compose UI/Foundation/Material 3, Graphics Shapes, Navigation 3, Adaptive, CameraX, DocumentFile): Apache License 2.0 (<https://source.android.com>).
- **Kotlin Standard Library, Coroutines & Serialization**: Apache License 2.0 (<https://github.com/JetBrains/kotlin>).
- **OkHttp**: Apache License 2.0 (<https://github.com/square/okhttp>).
- **Coil 3**: Apache License 2.0 (<https://github.com/coil-kt/coil>).
- **Multiplatform Markdown Renderer**: Apache License 2.0 (<https://github.com/mikepenz/multiplatform-markdown-renderer>).
- **ZXing Core**: Apache License 2.0 (<https://github.com/zxing/zxing>).
- **Shizuku API & Provider**: Apache License 2.0 (<https://github.com/RikkaApps/Shizuku-API>).
