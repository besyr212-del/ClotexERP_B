-- 281: أسطر قوالب الطلبيات تحمل علامة «كمية غير موزعة» كما أسطر الطلبية (كان استعلام القوالب يطلب العمود وهو غير موجود فيُرجع 500).
ALTER TABLE customer_order_template_lines ADD COLUMN IF NOT EXISTS is_undistributed boolean NOT NULL DEFAULT false;
