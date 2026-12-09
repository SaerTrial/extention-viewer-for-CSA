#ifndef CSA_DEMO_H
#define CSA_DEMO_H

#include <stddef.h>

/* buffer.c */
char *make_buffer(size_t n);
int fill_buffer(size_t n, int fail_early);

/* table.c: defined in a different translation unit than its callers */
int scale_factor(int mode);
int row_of(int key);

/* report.c */
int scaled(int mode);

/* loops.c */
int checksum(const int *data, int n);

/* taint.c */
int read_index(void);

/* taint_flow.c */
void run_command(void);
void list_directory(void);
int scaled_index(void);
int lookup_row(void);

#endif
