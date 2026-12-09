// The callees of t_ctu() and t_void() in flows.c, in a translation unit of their own.
static int stored;

int row_at(int key) { return key * 2; }

void store_at(int v) { stored = v; }
