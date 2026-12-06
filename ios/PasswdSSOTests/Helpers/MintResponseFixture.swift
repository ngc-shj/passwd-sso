import Foundation

/// The `/api/mobile/autofill-token` mint response the gate tests stage. The
/// expiry is in the future so a staging path that starts rejecting expired
/// tokens does not turn every "staged" positive control red for the wrong reason.
func mintResponseJSON(token: String = "up_tok_1", expiresAt: Date = Date().addingTimeInterval(300)) -> String {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return #"{"token":"\#(token)","expiresAt":"\#(formatter.string(from: expiresAt))","scope":["passwords:write"],"cnfJkt":"jkt1"}"#
}
