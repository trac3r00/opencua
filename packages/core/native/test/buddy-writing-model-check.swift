import Foundation

// Optional integration check with synthetic text only. Never opens a document.
@main
struct WritingCheck {
    @MainActor
    static func main() async {
        guard BuddyWritingModel.available() else {
            print("Apple model unavailable: local fallback")
            return
        }
        BuddyWritingModel.complete("Cancelled request", after: "", context: "") { _ in
            fatalError("cancelled request reached editor")
        }
        for (before, after) in [("Thank you for your ", " on the project."),
                                ("회의는 내일 오후 ", " 열립니다.")] {
            let result: String = await withCheckedContinuation { reply in
                BuddyWritingModel.complete(before, after: after, context: "Team meeting") {
                    reply.resume(returning: $0)
                }
            }
            precondition(!result.isEmpty && result.count <= 96 && !result.contains("\n"))
            print("Suggestion: \(before)[\(result)]\(after)")
        }
    }
}
