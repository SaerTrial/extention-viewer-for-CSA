// m::over(int) here, m::over(int, int) in over2.cpp: the call graph names both m::over.
#include "over.h"
namespace m {
int over(int a) { return a; }
}
int caller() { return m::over(1) + m::over(1, 2); }
