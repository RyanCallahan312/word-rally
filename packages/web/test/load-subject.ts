// Initialize once before any history runs. If the public module cannot load,
// report that failure at its first use without losing the other laws in the file.
export const loadSubject = async <T>(subject: Promise<T>) => {
  try {
    const value = await subject;

    return () => value;
  } catch (error) {
    return (): never => {
      throw error;
    };
  }
};
