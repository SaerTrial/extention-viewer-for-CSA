# Plain build of the demo (the analysis does not need it). inspect.c is left
# out because it calls clang_analyzer_* functions that only exist for the analyzer,
# gaps.cpp and gaps_lib.cpp because they need C++20 and are only for the analyzer,
# containers.cpp, stl.cpp, inheritance.cpp, z3.c, z3solver.c, z3solver.cpp, ctu_limit.cpp and ctu_limit/ because they are only for the analyzer too.
CC ?= cc
CXX ?= c++
CFLAGS ?= -std=c11 -Iinclude -Wall -O0 -g
CXXFLAGS ?= -std=c++17 -Iinclude -Wall -O0 -g
OBJS = src/main.o src/buffer.o src/table.o src/report.o src/loops.o src/taint.o src/taint_flow.o src/shapes.o

demo: $(OBJS)
	$(CXX) -o $@ $(OBJS)

clean:
	rm -f demo $(OBJS)
