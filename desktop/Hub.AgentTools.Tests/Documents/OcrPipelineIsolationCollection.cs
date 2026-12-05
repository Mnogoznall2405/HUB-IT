using Xunit;

namespace Hub.AgentTools.Tests.Documents;

// every class in this collection drives the real OCR pipeline through AppContainer isolation.
// the worker slot throttle is a cross-process kernel object: parallel xunit execution of these
// classes is not test parallelism but genuine production resource competition, and fixture
// lifecycle budgets are sized for serialized access. serializing the collection keeps every
// test honest about the production semantics it exercises.
[CollectionDefinition("OcrPipelineIsolation")]
public sealed class OcrPipelineIsolationCollection
{
}
