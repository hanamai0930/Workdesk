package components

// Workdesk 2.1.0 pins the eight verified Windows x64 partner bundles.
// Both supported suffixes use this same byte format and trusted whole-file hash.
type bundlePin struct {
	version, release, hash string
	bytes, componentBytes  int64
}

var bundlePins = map[string]bundlePin{
	"codex":    {"0.174.0", "codex-0.174.0-windows-amd64-347f30bf0aec023d", "04495c0580d3a8699250f975a21a87650424442f287a28c875880667dbdd0441", 168713194, 480141439},
	"deepseek": {"0.2.2-rc.5", "deepseek-0.2.2-rc.5-windows-amd64-c4b343ff0602332a", "cc70045a07fb8689b20f26b71752b67ef83e4278c5a7d070c284b9a069856d65", 340504281, 1201489088},
	"qwen":     {"0.28.4", "qwen-0.28.4-windows-amd64-2a195c80308ee3de", "6b83e15731d29fb3e01f6b2632de1481671c955a00c8d9f3d7bf7bf84ca64f10", 96667719, 215246747},
	"claude":   {"2.1.332", "claude-2.1.332-windows-amd64-081538ebd1276b11", "52cc8a334e23cca19cc00616eec9ce66cc879fd74a73c9a6bf08e6c777565839", 184387269, 403083994},
	"grok":     {"2.0.9", "grok-2.0.9-windows-amd64-06e305fc890b800c", "bbf9a4a3975bee87fcf546ac2034c9343a9128d6d71930707a550c3b510752ee", 172119818, 287701648},
	"gemini":   {"1.5.25", "gemini-1.5.25-windows-amd64-78b68aa31b0ad7f5", "d1d97dc30168ac25d50a2f5b362e87b0f6e956221adaa4dde79bf8d813f60c6a", 90893961, 281153824},
	"kimi":     {"2.8.0", "kimi-2.8.0-windows-amd64-94a3c94be41b0d78", "b2009981a60e0c4a1a5bb9ecbfb6aaa5414962f5c9524ca29ea9087c62a5185d", 56155963, 163147040},
	"glm":      {"4.0.0", "glm-4.0.0-windows-amd64-be5b481588eb2cc6", "5fe58fc7ce6643ce28e430a7fbf3f7247f14fe584840a96fddd8be442d3f8afc", 56541263, 76789396},
}
