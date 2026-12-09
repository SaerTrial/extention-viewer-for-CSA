// A small analyzer plugin with three checkers that use clang's taint API
// (clang/StaticAnalyzer/Checkers/Taint.h), to see what CSA Inspector's taint
// view makes of a checker that is not clang's own taint checker.
//
//   demo.PacketSource  taints the return value of read_packet(), and the first
//                      parameter of handle_request() when that is the top-level
//                      function.
//   demo.QuerySink     reports exec_query() on a tainted argument (the value or
//                      what it points to), with "Query built from a request".
//   demo.TaintPrinter  only prints the taint map (taint::printTaint).
//
// Build (macOS, Homebrew LLVM 19):
//   clang++ -std=c++17 -stdlib=libc++ -fPIC -shared -undefined dynamic_lookup \
//     $(llvm-config --cxxflags) -o TaintDemo.dylib TaintDemo.cpp
// Use: clang --analyze -Xclang -load -Xclang TaintDemo.dylib \
//        -Xclang -analyzer-checker=demo.PacketSource,demo.QuerySink ...

#include "clang/AST/Decl.h"
#include "clang/StaticAnalyzer/Checkers/Taint.h"
#include "clang/StaticAnalyzer/Core/BugReporter/BugReporter.h"
#include "clang/StaticAnalyzer/Core/BugReporter/BugType.h"
#include "clang/StaticAnalyzer/Core/Checker.h"
#include "clang/StaticAnalyzer/Core/PathSensitive/CallEvent.h"
#include "clang/StaticAnalyzer/Core/PathSensitive/CheckerContext.h"
#include "clang/StaticAnalyzer/Frontend/CheckerRegistry.h"

using namespace clang;
using namespace ento;

namespace {

bool calleeIs(const CallEvent &Call, StringRef Name) {
  const IdentifierInfo *II = Call.getCalleeIdentifier();
  return II && II->getName() == Name;
}

class PacketSource : public Checker<check::PostCall, check::BeginFunction> {
public:
  void checkPostCall(const CallEvent &Call, CheckerContext &C) const {
    if (!calleeIs(Call, "read_packet"))
      return;
    ProgramStateRef State = taint::addTaint(C.getState(), Call.getReturnValue());
    C.addTransition(State);
  }

  void checkBeginFunction(CheckerContext &C) const {
    if (!C.inTopFrame())
      return;
    const auto *FD = dyn_cast_or_null<FunctionDecl>(C.getLocationContext()->getDecl());
    if (!FD || FD->getName() != "handle_request" || FD->getNumParams() < 1)
      return;
    ProgramStateRef State = C.getState();
    const ParmVarDecl *P = FD->getParamDecl(0);
    SVal V = State->getSVal(State->getLValue(P, C.getLocationContext()));
    C.addTransition(taint::addTaint(State, V));
  }
};

class QuerySink : public Checker<check::PreCall> {
  const BugType BT{this, "Query built from a request", "Demo"};

public:
  void checkPreCall(const CallEvent &Call, CheckerContext &C) const {
    if (!calleeIs(Call, "exec_query") || Call.getNumArgs() < 1)
      return;
    ProgramStateRef State = C.getState();
    SVal Arg = Call.getArgSVal(0);
    std::vector<SymbolRef> Syms = taint::getTaintedSymbols(State, Arg);
    if (Syms.empty()) {
      if (std::optional<Loc> L = Arg.getAs<Loc>())
        Syms = taint::getTaintedSymbols(State, State->getSVal(*L, C.getASTContext().CharTy));
    }
    if (Syms.empty())
      return;
    ExplodedNode *N = C.generateNonFatalErrorNode();
    if (!N)
      return;
    auto R = std::make_unique<PathSensitiveBugReport>(BT, "Query built from a request", N);
    R->addRange(Call.getArgSourceRange(0));
    for (SymbolRef S : Syms)
      R->markInteresting(S);
    C.emitReport(std::move(R));
  }
};

// A checker needs at least one callback to register; this one does nothing.
class TaintPrinter : public Checker<check::BeginFunction> {
public:
  void checkBeginFunction(CheckerContext &) const {}
  void printState(raw_ostream &Out, ProgramStateRef State, const char *NL,
                  const char *Sep) const override {
    taint::printTaint(State, Out, NL, Sep);
  }
};

} // namespace

extern "C" void clang_registerCheckers(CheckerRegistry &Registry) {
  Registry.addChecker<PacketSource>(
      "demo.PacketSource", "Taints read_packet()'s result and handle_request()'s first parameter", "");
  Registry.addChecker<QuerySink>(
      "demo.QuerySink", "Reports exec_query() on tainted data", "");
  Registry.addChecker<TaintPrinter>(
      "demo.TaintPrinter", "Prints the taint map into the program state", "");
}

extern "C" const char clang_analyzerAPIVersionString[] = CLANG_ANALYZER_API_VERSION_STRING;
