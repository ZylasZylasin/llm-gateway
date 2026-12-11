# wb2api 本地修复说明

基线：https://github.com/linguo2625469/workbuddy2api-panel @ 73a7560（1.13.0-panel）
许可证：MIT

## 为什么要改

WorkBuddy 的错误体有两种形态：

1. OpenAI 兼容：`{"error":{"message":"...","code":14018}}`
2. 原生信封：`{"code":14018,"msg":"积分不足"}`（没有 error 键）

原实现（FrameKind / writeFrame / Aggregate）只认第 1 种。第 2 种会被判成
ErrNone 或被当成正常 chunk，结果是：账号不冷却、不换号，客户端一直收到
余额不足或限流错误。流式请求尤其明显，因为错误帧走的是 200 + SSE。

## 改了哪些文件

| 文件 | 函数 | 改动 |
|---|---|---|
| internal/upstream/hint.go | FrameKind | 三级文本回落 + 结构化业务码分类 |
| internal/upstream/sse.go | isErrorEnvelope / writeFrame / Aggregate | 识别原生错误信封，原样透传并触发观察者 |
| internal/server/handler.go | chatCompletions 流式分支 / 非流式 Aggregate 分支 | 解绑粘性；非流式错误信封走换号 |

## 验证

新增测试文件：`internal/upstream/framekind_test.go`、`internal/server/rotate_envelope_test.go`。
全部 `go test ./...` 通过。

## 完整差异

```diff
diff --git a/internal/server/handler.go b/internal/server/handler.go
index 4707e79..b81193c 100644
--- a/internal/server/handler.go
+++ b/internal/server/handler.go
@@ -1095,12 +1095,18 @@ func (h *Handler) chatCompletions(w http.ResponseWriter, r *http.Request) {
 				st.outcome = reqlog.OutcomeStreamError
 				log.Printf("WARN: [server] stream acct=%s model=%s: empty upstream stream (200+0 frames)", logfmt.Label(acct.UID, acct.Nickname), bareModel)
 			case errFrame != "":
-				// 上游以 error 帧报错（6004 限流 / 内容拦截 / 审核）：按帧内容分类并
+				// 上游以 error 帧报错（6004 限流 / 内容拦截 / 余额耗尽）：按帧内容分类并
 				// 处置账号——**不记成功、不清 11102 负缓存、不绑粘性**。此前这些动作
 				// 在流开始前就做了，于是一个正在限流的号被当成健康号，粘性还会把
 				// 整个会话钉在它身上，后续每轮都失败。
 				kind := upstream.FrameKind(errFrame)
 				h.applyErrorPolicy(acct.UID, kind, errFrame, bareModel, nil)
+				// 已开流无法重试，但必须立刻解绑粘性：否则同一会话下一轮仍会
+				// PickByUID 命中这个刚失败的号（FrameKind 修复前判成 ErrNone 时
+				// 它甚至不进冷却，会话就被永久钉死在同一账号上）。
+				if stickyUID != "" && acct.UID == stickyUID {
+					unbindSticky()
+				}
 				st.status = http.StatusServiceUnavailable
 				st.outcome = reqlog.OutcomeStreamError
 				log.Printf("WARN: [server] stream acct=%s model=%s: upstream error frame kind=%s payload=%s",
@@ -1170,6 +1176,20 @@ func (h *Handler) chatCompletions(w http.ResponseWriter, r *http.Request) {
 		rc.Close()
 		if err != nil {
 			recordAttempt(acct.UID, pool.TokenUsageDelta{}, 0, false, attemptStarted, 0)
+			// 上游 200 + 业务错误信封（code 14018 / 6004 / msg-only）：这不是解析
+			// 失败，而是账号级拒绝。必须走与 4xx 相同的处置——冷却该号并换下一个，
+			// 否则错误体被写成 200、账号还被记成功清掉冷却，后续请求继续撞同一号。
+			var ue *upstream.Error
+			if errors.As(err, &ue) {
+				st.status = http.StatusServiceUnavailable
+				lastErr = ue
+				h.applyErrorPolicy(acct.UID, ue.Kind, ue.Msg, bareModel, ue)
+				fail(acct.UID)
+				if !rotateBackoff(i, r.Context()) {
+					break
+				}
+				continue
+			}
 			// 上游流解析失败：客户端还没看到任何输出，回 502 并告知原因。
 			writeOpenAIError(w, http.StatusBadGateway, "upstream_parse", err.Error())
 			st.status = http.StatusBadGateway
diff --git a/internal/upstream/hint.go b/internal/upstream/hint.go
index 6d252b8..6cc0577 100644
--- a/internal/upstream/hint.go
+++ b/internal/upstream/hint.go
@@ -106,22 +106,67 @@ func FrameHintFunc(ctxFn func() HintContext) func(string) string {
 	}
 }
 
-// FrameKind 从 SSE error 帧 payload 判定 ErrKind：6004 模型级限流的流式形态
-// （IsModelRateLimit 对帧 JSON 直接命中）优先；其余取帧内 error.message 走
-// Classify（请求级 400 口径）。判不出 → ErrNone（无 hint）。
+// FrameKind 从 SSE error 帧 payload 判定 ErrKind。
+//
+// 与旧实现的差别（重要）：旧版只解析 OpenAI 嵌套形态 {"error":{"message":...}}，
+// WorkBuddy 原生信封是顶层 {"code":14018,"msg":"积分不足"} / {"code":14003,"msg":"..."}，
+// 解析不出 error.message 就直接返回 ErrNone。结果是流式请求撞到余额耗尽或限流时，
+// applyErrorPolicy 走 default 分支「只换号不罚」，账号既不冷却也不禁用，下一个请求
+// 仍被加权随机选中 —— 现象就是「一直提示余额不足 / 限流后不换号」。
+//
+// 新口径：
+//  1. IsModelRateLimit 直接命中 → ErrSoftRate（6004 流式形态，保持原优先）；
+//  2. 文本提取三级回落：嵌套 error.message → 顶层 msg/message → 整个 payload；
+//  3. 先用 400 口径分类（保住 prompt_too_long / bad_params / content_blocked 等
+//     请求级语义），判不出（ErrNone/ErrClient）再按 429 口径判一次——流式 error 帧
+//     没有 HTTP 状态码，上游拒绝语义更接近 429，而不是请求格式错误；
+//  4. 仍判不出才返回 ErrNone。
 func FrameKind(payload string) ErrKind {
+	// 非错误信封（含 choices、或 code=0/200 且无 error 键）直接 none：
+	// 正常 chunk 不该被 hint 分类误伤。
+	var probe map[string]any
+	if json.Unmarshal([]byte(payload), &probe) == nil && !isErrorEnvelope(probe) {
+		return ErrNone
+	}
 	if IsModelRateLimit(payload) {
 		return ErrSoftRate
 	}
-	var f struct {
+	var nested struct {
 		Error struct {
 			Message string `json:"message"`
 		} `json:"error"`
 	}
-	if json.Unmarshal([]byte(payload), &f) != nil || f.Error.Message == "" {
-		return ErrNone
+	text := ""
+	if json.Unmarshal([]byte(payload), &nested) == nil {
+		text = nested.Error.Message
+	}
+	if text == "" {
+		var flat struct {
+			Msg     string `json:"msg"`
+			Message string `json:"message"`
+		}
+		if json.Unmarshal([]byte(payload), &flat) == nil {
+			text = flat.Msg
+			if text == "" {
+				text = flat.Message
+			}
+		}
+	}
+	// 分类顺序：原始 JSON 先判（保住结构化业务码 11102/14018/6021 的精确判定），
+	// 再退回解码后的明文（JSON 转义场景），最后按 429 口径兜底限流。
+	// 不能把两者拼成一个字符串——拼接后 JSON 不再合法，hasBusinessCode 的结构化
+	// 判定会失效，11102 这类「靠 code 认」的错误会被误归限流。
+	kind := Classify(http.StatusBadRequest, payload)
+	if (kind == ErrNone || kind == ErrClient) && text != "" {
+		kind = Classify(http.StatusBadRequest, text)
+	}
+	if kind == ErrNone || kind == ErrClient {
+		kind = Classify(http.StatusTooManyRequests, payload)
+	}
+	if (kind == ErrNone || kind == ErrClient) && text != "" {
+		kind = Classify(http.StatusTooManyRequests, text)
 	}
-	return Classify(http.StatusBadRequest, f.Error.Message)
+	return kind
 }
 
 // isModelParamInvalid 上游 11133 body 判定（code 11133 / extError.code=
diff --git a/internal/upstream/sse.go b/internal/upstream/sse.go
index d4688e3..597472f 100644
--- a/internal/upstream/sse.go
+++ b/internal/upstream/sse.go
@@ -24,6 +24,58 @@ var errEmptyStream = errors.New("upstream stream contained no valid data events"
 // upstream_parse 同语义），与客户端断连类错误区分。
 func IsEmptyStreamError(err error) bool { return errors.Is(err, errEmptyStream) }
 
+// isErrorEnvelope 判定一帧/一段 JSON 是否为上游的**业务错误信封**，而不是正常 chunk。
+//
+// 为什么需要：WorkBuddy 的错误体有两种形态——
+//   - OpenAI 兼容：{"error":{"message":"...","code":14018}}
+//   - 原生信封：    {"code":14018,"msg":"积分不足"}（无 error 键）
+//
+// 旧实现只认 error 键，第二种会被当成普通 chunk 走 normalizeFrame/聚合，
+// 结果既拿不到账号处置信号（不冷却、不换号），又可能把错误内容剥成空响应。
+//
+// 判定口径（保守，避免误伤正常帧）：
+//  1. 有 error 键 → 错误；
+//  2. 有 choices 键 → 正常 chunk（OpenAI 流式/非流式都必带）；
+//  3. 无 choices 时看顶层 code：非 0 / 非 200 视为错误；code 为字符串同理；
+//  4. 无 code 但有非空 msg → 错误（WorkBuddy 的 msg-only 形态）；
+//  5. 其余（如仅含 usage 的末帧）→ 正常。
+func isErrorEnvelope(obj map[string]any) bool {
+	if _, ok := obj["error"]; ok {
+		return true
+	}
+	if _, ok := obj["choices"]; ok {
+		return false
+	}
+	if c, ok := obj["code"]; ok {
+		switch v := c.(type) {
+		case float64:
+			return v != 0 && v != 200
+		case string:
+			s := strings.TrimSpace(v)
+			return s != "" && s != "0" && s != "200"
+		}
+	}
+	if m, ok := obj["msg"].(string); ok && strings.TrimSpace(m) != "" {
+		return true
+	}
+	return false
+}
+
+// envelopeError 把业务错误信封转成带分类的 *Error，让非流式路径也能复用
+// 「冷却 + 换号」的处置链路。Status 仅用于观测，分类交给 FrameKind。
+func envelopeError(payload string, obj map[string]any) *Error {
+	status := 200
+	if code, ok := obj["code"].(float64); ok {
+		switch {
+		case code == 14018:
+			status = 402 // 积分耗尽
+		case code == 14003 || code == 6004:
+			status = 429 // 限流
+		}
+	}
+	return &Error{Kind: FrameKind(payload), Status: status, Msg: payload}
+}
+
 // Aggregate 读取完整 SSE 流，聚合 delta.content 为单个 OpenAI chat.completion 响应。
 // 分片/半行由 bufio.Reader.ReadString 处理；遇到 "data: [DONE]" 结束。
 // tool_calls 以流式 delta 到达（按 index 合并：首片带 id/type/name，后续只带 arguments 片段）。
@@ -154,6 +206,12 @@ func Aggregate(r io.Reader) (map[string]any, error) {
 			} else {
 				var chunk map[string]any
 				if json.Unmarshal([]byte(payload), &chunk) == nil {
+					// 上游以业务错误信封结束（200 + code/msg）：不能当成功聚合，
+					// 否则 handler 会 NoteSuccess 清冷却、把错误内容写成 200 响应，
+					// 账号永远留在池里。返回带分类的 *Error，由 handler 走换号路径。
+					if isErrorEnvelope(chunk) {
+						return nil, envelopeError(payload, chunk)
+					}
 					// 有效事件计数：仅 JSON 解析成功的数据帧计入（解析失败沿用静默 continue）。
 					validEvents++
 					if v, ok := chunk["id"].(string); ok && id == "" {
@@ -685,11 +743,12 @@ func StreamHint(w http.ResponseWriter, r io.Reader, hintFn func(string) string,
 			}
 			return 0, nil
 		}
-		// 上游错误帧透传（error-passthrough）：带 error 键的帧**原样写出**，不走
-		// normalizeFrame 白名单——白名单会剥掉 error 字段，客户端就看不到上游
-		// code/msg/requestId。error.message 即上游原文（如 6004 限流、审核拦截），
-		// 计入有效帧（避免误判空流补写 "empty upstream stream"）。
-		if _, hasErr := obj["error"]; hasErr {
+		// 上游错误帧透传（error-passthrough）：带 error 键或业务错误信封
+		// （顶层 code 非 0/200、或 msg-only）的帧**原样写出**，不走
+		// normalizeFrame 白名单——白名单会剥掉 error/code/msg 字段，客户端就看不到
+		// 上游 code/msg/requestId。error.message 或 msg 即上游原文（如 6004 限流、
+		// 积分耗尽），计入有效帧（避免误判空流补写 "empty upstream stream"）。
+		if isErrorEnvelope(obj) {
 			// 旁路通知（账号处置用）：原始 payload 交给观察者，透传字节不变。
 			if o.onErrorFrame != nil {
 				o.onErrorFrame(payload)
```
