char *read_packet(void);
int exec_query(const char *);
int atoi(const char *);
static int table[16];
void from_call(void) { char *p = read_packet(); if (!p) return; exec_query(p); }
int to_index(void) { char *p = read_packet(); int n = p ? atoi(p) : 0; return table[n]; }
void handle_request(const char *req) { exec_query(req); }
