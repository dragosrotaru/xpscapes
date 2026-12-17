// Optional local helper. Every request starts an empty session with no tools.
import Foundation
import FoundationModels

struct Field: Decodable {
    let name: String
    let choices: [String]?
    let minimum: Double?
    let maximum: Double?

    func property() throws -> DynamicGenerationSchema.Property {
        let schema: DynamicGenerationSchema
        if let choices, !choices.isEmpty {
            schema = .init(name: name.capitalized, anyOf: choices)
        } else if let minimum, let maximum, minimum <= maximum {
            schema = .init(type: Double.self, guides: [.range(minimum...maximum)])
        } else {
            throw CocoaError(.coderInvalidValue)
        }
        return .init(name: name, schema: schema)
    }
}

struct Request: Decodable {
    let prompt: String
    let fields: [Field]
}

do {
    let model = SystemLanguageModel.default
    guard case .available = model.availability else {
        FileHandle.standardError.write(Data("On-device model unavailable.\n".utf8))
        exit(1)
    }
    let input = FileHandle.standardInput.readDataToEndOfFile()
    let request = try JSONDecoder().decode(Request.self, from: input)
    let root = DynamicGenerationSchema(name: "Scape", properties: try request.fields.map { try $0.property() })
    let schema = try GenerationSchema(root: root, dependencies: [])
    let session = LanguageModelSession(model: model)
    let response = try await session.respond(
        to: request.prompt, schema: schema,
        options: GenerationOptions(samplingMode: .greedy, maximumResponseTokens: 100)
    )
    print(response.content.jsonString)
} catch {
    FileHandle.standardError.write(Data("On-device generation failed. \(error.localizedDescription)\n".utf8))
    exit(1)
}
