package qtaskcore

import "encoding/json"

// isObject reports whether raw is a JSON object, the only body the engine stores.
func isObject(raw json.RawMessage) bool {
	var m map[string]json.RawMessage
	return json.Unmarshal(raw, &m) == nil && m != nil
}
