// Callees of main.cpp that are defined in other translation units (lib.cpp,
// old.cpp), or nowhere. Each is there for one reason a call is not inlined.
#ifndef CSA_FIXTURE_GAPS_H
#define CSA_FIXTURE_GAPS_H

int plain_fn(int a);
int big_fn(int a);
int variadic_fn(int a, ...);
int paren_init_fn(int a);
int requires_fn(int a);
int old_fn(int a);
int nowhere_fn(int a);

#endif
